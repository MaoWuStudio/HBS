// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createHarnessSessionBranchSnapshot,
  createInMemoryHarnessStorage,
  decodeHarnessMessage,
  decodeHarnessSessionSnapshot,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessProviderContinuation,
  type HarnessSessionSnapshot,
  type HarnessSteeringInput,
  type HarnessStorage,
  type HarnessTool,
  type HarnessToolResult,
} from '../src/index.js'
import { synchronousToolHistoryWithTurnStart } from '../src/synchronousToolHistory.js'
import { collectEvents, deferred, text } from './support/harnessTestHelpers.js'

const continuation: HarnessProviderContinuation = {
  schemaVersion: 1,
  provider: 'test',
  protocol: 'native',
  modelId: 'model-1',
  data: { parts: [{ signature: 'opaque-signature', encrypted: 'opaque-state' }] },
}
const emptySchema = { type: 'object' as const, properties: {}, additionalProperties: false }
const completedResult = (value: string): HarnessToolResult => ({ status: 'completed', content: [text(value)] })

describe('native continuation and public streaming lifecycle', () => {
  const call = (id: string) => ({ id, name: 'lookup', arguments: {}, argumentsJson: '{}' })
  const input = { sessionId: 'continuation', modelId: 'model-1', message: [text('look up both')] }
  const lookup = (execute: HarnessTool['execute']): HarnessTool => ({
    name: 'lookup',
    inputSchema: emptySchema,
    concurrency: 'parallel_safe',
    execute,
  })

  it.each([
    { done: { nextAction: 'provider_continuation' }, state: true, code: 'tool_call_incomplete' },
    { done: { nextAction: 'complete', discardUnfinishedToolDrafts: true }, state: true, code: 'tool_call_incomplete' },
    { done: { nextAction: 'provider_continuation', discardUnfinishedToolDrafts: true }, state: false, code: 'provider_continuation_missing' },
  ] as const)('requires explicit abandonment and durable continuation for a tool draft ($code)', async ({ done, state, code }) => {
    const execute = vi.fn()
    const core = createHarnessCore({
      tools: [lookup(execute)],
      model: {
        async *stream() {
          yield { type: 'tool_call_delta', callId: 'draft', name: 'lookup', argumentsDelta: '{}' }
          if (state) yield { type: 'provider_continuation', continuation }
          yield { type: 'done', ...done }
        },
      },
    })
    expect((await collectEvents(core.runTurn(input))).at(-1)).toMatchObject({ type: 'turn_failed', code })
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([false, true])('retains an explicit truncated sample without executing partial or complete tools (complete=%s)', async (completeTool) => {
    const execute = vi.fn()
    const storage = createInMemoryHarnessStorage()
    const outcome = { status: 'incomplete' as const, reason: 'model_context_window_exceeded', retryable: false }
    const core = createHarnessCore({
      storage,
      tools: [lookup(execute)],
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'partial answer' }
          if (completeTool) yield { type: 'tool_call', call: call('complete') }
          yield { type: 'tool_call_delta', callId: 'partial', name: 'lookup', argumentsDelta: '{"query":' }
          yield { type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome }
        },
      },
    })
    const events = await collectEvents(core.runTurn(input))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', outcome })
    expect(execute).not.toHaveBeenCalled()
    const restored = createHarnessCore({ storage, model: { async *stream() { yield { type: 'done' } } } })
    const saved = await restored.getSession(input.sessionId)
    expect(saved?.turns.at(-1)?.outcome).toEqual(outcome)
    expect(saved?.messages.some((message) => message.content.some((part) => part.type === 'text' && part.text === 'partial answer'))).toBe(true)
    expect(saved?.messages.flatMap((message) => message.assistantParts ?? []).some((part) => part.type === 'tool_call' && part.callId === 'partial')).toBe(false)
    await collectEvents(restored.runTurn({ ...input, message: [text('continue')] }))
    expect(execute).not.toHaveBeenCalled()
  })

  it('continues a finished turn after a Host event and rejects stale or mutated continuations', async () => {
    const storage = createInMemoryHarnessStorage()
    const execute = vi.fn(async () => completedResult('background session 7'))
    let samples = 0
    const first = createHarnessCore({
      storage,
      tools: [lookup(execute)],
      model: {
        async *stream() {
          if (samples++ === 0) yield { type: 'tool_call', call: call('start-command') }
          else yield { type: 'text_delta', delta: 'Waiting for the command.' }
          yield { type: 'done' }
        },
      },
    })
    await collectEvents(first.runTurn({ ...input, turnId: 'initial' }))
    const before = (await first.getSession(input.sessionId))!

    // Mutating original instruction must be rejected without modifying history.
    await expect(collectEvents(first.runTurn({
      ...input,
      continueFromTurnId: 'initial',
      message: [text('different instruction')],
    }))).rejects.toThrow('preserve the original user input')
    expect(await first.getSession(input.sessionId)).toEqual(before)

    const next = createHarnessCore({
      storage,
      tools: [lookup(execute)],
      model: {
        async *stream(request) {
          expect(request.messages.filter((message) => message.role === 'user')).toHaveLength(1)
          expect(request.messages.some((message) => message.role === 'tool')).toBe(true)
          expect(request.context).toEqual([{ content: [text('Command session 7 completed.')] }])
          yield { type: 'text_delta', delta: 'The command completed. Work finished.' }
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(next.runTurn({
      ...input, turnId: 'follow-up', continueFromTurnId: 'initial',
      context: [{ content: [text('Command session 7 completed.')] }],
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    const after = (await next.getSession(input.sessionId))!
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(after.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(after.turns[1]?.inputMessageId).toBe(after.turns[0]?.inputMessageId)
    const branch = createHarnessSessionBranchSnapshot({
      snapshot: after, boundaryMessageId: before.messages.at(-1)!.id,
      targetSessionId: 'before-background-completion', createdAt: after.updatedAt,
    })
    expect(branch.turns).toEqual(before.turns)
    expect(branch.messages).toEqual(before.messages)
    expect(execute).toHaveBeenCalledOnce()

    // Stale continuation after newer user work is rejected without calling model.
    const stream = vi.fn(async function* () { yield { type: 'text_delta' as const, delta: 'done' }; yield { type: 'done' as const } })
    const staleCore = createHarnessCore({ model: { stream } })
    await collectEvents(staleCore.runTurn({ ...input, turnId: 'old' }))
    await collectEvents(staleCore.runTurn({ ...input, turnId: 'new', message: [text('new user work')] }))
    const beforeStale = await staleCore.getSession(input.sessionId)
    await expect(collectEvents(staleCore.runTurn({ ...input, continueFromTurnId: 'old' }))).rejects.toThrow('latest successfully completed turn')
    expect(await staleCore.getSession(input.sessionId)).toEqual(beforeStale)
    expect(stream).toHaveBeenCalledTimes(2)
  })

  it('retains native state on disconnect or interrupted Host settlement', async () => {
    const disconnectCore = createHarnessCore({ model: { async *stream() { yield { type: 'provider_continuation', continuation } } } })
    expect((await collectEvents(disconnectCore.runTurn(input))).at(-1)?.type).toBe('turn_failed')
    expect((await disconnectCore.getSession(input.sessionId))?.messages[1]?.providerContinuation).toEqual(continuation)

    const structuredCore = createHarnessCore({
      model: {
        capabilities: { toolCalls: false, reasoning: true, finalOutputJsonSchema: true },
        async *stream() {
          yield { type: 'reasoning_delta', delta: 'Public thought' }
          yield { type: 'text_delta', delta: '{"ok":true}' }
          yield { type: 'final_output', value: { ok: true } }
          yield { type: 'provider_continuation', continuation }
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(structuredCore.runTurn({
      ...input,
      finalOutput: { name: 'result', jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } },
      resolveTerminalAssistantMetadata: () => { throw new Error('Host metadata unavailable') },
    }))
    expect(events.at(-1)?.type).toBe('turn_failed')
    const assistant = (await structuredCore.getSession(input.sessionId))?.messages[1]
    expect(assistant?.providerContinuation).toEqual(continuation)
    expect(assistant?.finalOutput?.canonicalJson).toBe('{"ok":true}')
    expect(assistant?.assistantParts).toEqual([{ type: 'reasoning', text: 'Public thought' }, { type: 'text', text: '{"ok":true}' }])
  })

  it.each(['beforeStop', 'metadata'] as const)('keeps a validated output when %s cancels settlement', async (boundary) => {
    const controller = new AbortController()
    const core = createHarnessCore({
      model: {
        capabilities: { toolCalls: false, reasoning: false, finalOutputJsonSchema: true },
        async *stream() {
          yield { type: 'final_output', value: { ok: true } }
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({
      ...input,
      signal: controller.signal,
      finalOutput: { name: 'result', jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
      lifecycle: { beforeStop: () => { if (boundary === 'beforeStop') controller.abort(); return [] } },
      resolveTerminalAssistantMetadata: () => { if (boundary === 'metadata') controller.abort(); return undefined },
    }))
    expect(events.at(-1)?.type).toBe('turn_cancelled')
    expect(events.some((event) => event.type === 'final_output')).toBe(false)
    const session = await core.getSession(input.sessionId)
    expect(session?.turns.at(-1)?.status).toBe('cancelled')
    expect(session?.messages.at(-1)).toMatchObject({ finalOutput: { canonicalJson: '{"ok":true}' }, metadata: { incomplete: true } })
  })

  it('preserves order and native state through parallel tools and a fresh runtime without replaying execution', async () => {
    const storage = createInMemoryHarnessStorage()
    const native = { ...continuation, data: { parts: [{ signature: 'opaque-signature' }] } }
    let requestIndex = 0
    const execute = vi.fn(async () => completedResult('found'))
    const model: HarnessModel = {
      async *stream(request) {
        if (requestIndex++ === 0) {
          yield { type: 'reasoning_delta', delta: 'checking' }
          yield { type: 'text_delta', delta: 'before' }
          yield { type: 'tool_call_delta', callId: 'a', name: 'lookup', argumentsDelta: '{' }
          yield { type: 'reasoning_delta', delta: 'comparing' }
          yield { type: 'tool_call_delta', callId: 'b', name: 'lookup', argumentsDelta: '{}' }
          expect(execute).not.toHaveBeenCalled()
          yield { type: 'tool_call_delta', callId: 'a', argumentsDelta: '}' }
          yield { type: 'tool_call', call: call('a') }
          yield { type: 'tool_call', call: call('b') }
          yield { type: 'provider_continuation', continuation: native }
          native.data.parts[0]!.signature = 'mutated-after-emission'
          expect(execute).not.toHaveBeenCalled()
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          const assistant = request.messages.find((message) => message.role === 'assistant')!
          expect(assistant.providerContinuation?.data).toEqual({ parts: [{ signature: 'opaque-signature' }] })
          expect(Object.isFrozen(assistant.providerContinuation?.data.parts)).toBe(true)
          expect(assistant).not.toHaveProperty('assistantParts')
          expect(assistant).not.toHaveProperty('reasoning')
          expect(request.messages.filter((message) => message.role === 'tool')).toHaveLength(2)
          yield { type: 'reasoning_delta', delta: 'complete' }
          yield { type: 'text_delta', delta: 'answer' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    }
    let core = createHarnessCore({ model, storage, tools: [lookup(execute)] })
    const events = await collectEvents(core.runTurn(input))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(execute).toHaveBeenCalledTimes(2)
    expect(events.filter((event) => event.type === 'tool_call_delta')).toHaveLength(3)
    expect(events.some((event) => (event as { type: string }).type === 'provider_continuation')).toBe(false)
    const snapshot = await core.getSession(input.sessionId)
    expect(snapshot?.messages[1]?.assistantParts).toEqual([
      { type: 'reasoning', text: 'checking' },
      { type: 'text', text: 'before' },
      { type: 'tool_call', callId: 'a' },
      { type: 'reasoning', text: 'comparing' },
      { type: 'tool_call', callId: 'b' },
    ])
    core = createHarnessCore({ model, storage, tools: [lookup(execute)] })
    await collectEvents(core.runTurn({ ...input, message: [text('continue')] }))
    expect(execute).toHaveBeenCalledTimes(2)
    expect((await core.getSession(input.sessionId))?.messages[1]).toEqual(snapshot?.messages[1])
  })

  it.each(['disconnect', 'done-with-partial', 'cancel'] as const)('never executes partial arguments after %s', async (ending) => {
    const execute = vi.fn()
    const controller = new AbortController()
    const core = createHarnessCore({
      tools: [lookup(execute)],
      model: {
        async *stream() {
          yield { type: 'reasoning_delta', delta: 'working' }
          yield { type: 'tool_call_delta', callId: 'a', name: 'lookup', argumentsDelta: '{"query":' }
          if (ending === 'done-with-partial') yield { type: 'done' }
          if (ending === 'cancel') controller.abort()
        },
      },
    })
    const events = await collectEvents(core.runTurn({ ...input, signal: controller.signal }))
    expect(events.at(-1)?.type).toBe(ending === 'cancel' ? 'turn_cancelled' : 'turn_failed')
    expect(execute).not.toHaveBeenCalled()
    const snapshot = await core.getSession(input.sessionId)
    expect(snapshot?.messages[1]?.assistantParts).toEqual([{ type: 'reasoning', text: 'working' }])
    expect(snapshot?.messages[1]?.toolCalls).toBeUndefined()
  })

  it('does not execute complete tool calls when stream disconnects before done or fails after done', async () => {
    const execute = vi.fn()
    const storage = createInMemoryHarnessStorage()
    const core = createHarnessCore({
      storage,
      tools: [lookup(execute)],
      model: {
        async *stream() {
          yield { type: 'tool_call', call: call('a') }
          yield { type: 'provider_continuation', continuation }
        },
      },
    })
    expect((await collectEvents(core.runTurn(input))).at(-1)?.type).toBe('turn_failed')
    const recovered = createHarnessCore({
      storage,
      tools: [lookup(execute)],
      model: {
        async *stream(request) {
          expect(request.messages.find((message) => message.role === 'assistant')?.providerContinuation).toEqual(continuation)
          expect(request.messages.find((message) => message.role === 'tool')?.toolResult?.status).toBe('cancelled')
          yield { type: 'done' }
        },
      },
    })
    await collectEvents(recovered.runTurn(input))
    expect(execute).not.toHaveBeenCalled()

    for (const ending of ['throw', 'event'] as const) {
      const afterDoneCore = createHarnessCore({
        tools: [lookup(execute)],
        model: {
          async *stream() {
            yield { type: 'tool_call', call: call('a') }
            yield { type: 'done', finishReason: 'tool_calls' }
            if (ending === 'throw') throw new Error('Transport failed after terminal event')
            yield { type: 'text_delta', delta: 'illegal event after done' }
          },
        },
      })
      expect((await collectEvents(afterDoneCore.runTurn(input))).at(-1)?.type).toBe('turn_failed')
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it('validates provider continuation envelopes and tolerates unknown v1 optional fields', async () => {
    for (const invalid of [
      { ...continuation, schemaVersion: 2 },
      { ...continuation, provider: '' },
      { ...continuation, data: { invalid: Number.NaN } },
    ]) {
      const core = createHarnessCore({
        model: {
          async *stream() {
            yield { type: 'provider_continuation', continuation: invalid } as unknown as HarnessModelEvent
            yield { type: 'done' }
          },
        },
      })
      const events = await collectEvents(core.runTurn(input))
      expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'invalid_provider_continuation' })
      const messages = (await core.getSession(input.sessionId))!.messages
      expect(messages[0]?.content).toEqual(input.message)
      expect(messages.every((message) => message.providerContinuation === undefined)).toBe(true)
      expect(() => decodeHarnessMessage({
        id: 'future',
        role: 'assistant',
        content: [],
        createdAt: 1,
        providerContinuation: invalid,
      })).toThrow()
    }

    const decoded = decodeHarnessMessage({
      id: 'future-v1',
      role: 'assistant',
      content: [],
      createdAt: 1,
      providerContinuation: { ...continuation, futureEnvelopeField: true },
    })
    expect(decoded.providerContinuation).toEqual(continuation)
  })

  it('anchors turnStartMessageIndex across continueFromTurnId and retryOf turns and releases compaction turns', async () => {
    const turnStartIndices: Array<{ count: number; turnStart: number | undefined }> = []
    const releasedTurns: Array<[string, string]> = []
    let step = 0
    const execute = vi.fn(async () => completedResult('ok'))
    const core = createHarnessCore({
      tools: [lookup(execute)],
      model: {
        releaseTurn: (sessionId, turnId) => { releasedTurns.push([sessionId, turnId]) },
        async *stream(request) {
          if (request.trailingUserInstruction !== undefined) {
            yield { type: 'text_delta', delta: 'Compacted summary.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          step += 1
          turnStartIndices.push({ count: request.messages.length, turnStart: request.turnStartMessageIndex })
          if (step === 1 || step === 3 || step === 5) {
            yield { type: 'tool_call', call: call(`c-${step}`) }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (step === 4) {
            yield {
              type: 'done',
              finishReason: 'length',
              nextAction: 'incomplete',
              outcome: { status: 'incomplete', reason: 'max_tokens', message: 'hit limit', retryable: true },
            }
            return
          }
          yield { type: 'text_delta', delta: `answer-${step}` }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })

    expect((await collectEvents(core.runTurn({
      sessionId: 'cont-idx',
      turnId: 'turn-1',
      inputMessageId: 'u-1',
      message: [text('Start background task')],
    }))).at(-1)?.type).toBe('turn_completed')
    expect(turnStartIndices.slice(0, 2)).toEqual([{ count: 1, turnStart: 1 }, { count: 3, turnStart: 1 }])

    expect((await collectEvents(core.runTurn({
      sessionId: 'cont-idx',
      turnId: 'turn-2',
      inputMessageId: 'u-1',
      continueFromTurnId: 'turn-1',
      message: [text('Start background task')],
    }))).at(-1)?.type).toBe('turn_completed')
    expect(turnStartIndices.slice(2, 4)).toEqual([{ count: 4, turnStart: 4 }, { count: 6, turnStart: 4 }])

    const retryRequestId = (await core.getSession('cont-idx'))!.turns.at(-1)!.samplingCheckpoint!.requestId
    expect((await collectEvents(core.runTurn({
      sessionId: 'cont-idx',
      turnId: 'turn-3',
      inputMessageId: 'u-1',
      retryOf: retryRequestId,
      message: [text('Start background task')],
    }))).at(-1)?.type).toBe('turn_completed')
    expect(turnStartIndices.slice(4)).toEqual([{ count: 6, turnStart: 4 }, { count: 8, turnStart: 4 }])

    const releasedBeforeCompact = releasedTurns.length
    expect((await core.compactSession({ sessionId: 'cont-idx' })).status).toBe('compacted')
    expect(releasedTurns.slice(releasedBeforeCompact)).toEqual([['cont-idx', expect.stringMatching(/^compaction:/u)]])
  })
})

describe('same-turn steering', () => {
  it.each(['answer', 'failed-tool', 'cancel-tool', 'stream-error', 'incomplete'] as const)(
    'retains locally claimed boundary inputs without claiming a live acknowledgement (%s)', async ending => {
      const controller = new AbortController()
      const input = { id: 'guide', message: [text('Continue here.')], metadata: { origin: 'test' } }
      const samples: HarnessModelRequest[] = []
      let pending = false
      const execute = vi.fn(() => {
        if (ending === 'cancel-tool') controller.abort()
        return { status: 'failed' as const, content: [text('Not available.')] }
      })
      const core = createHarnessCore({
        tools: [{ name: 'lookup', inputSchema: emptySchema, execute }],
        model: { async *stream(request) {
          samples.push(request)
          if (samples.length === 1) {
            pending = true
            yield { type: 'steering', inputs: await request.steering!.receive(), status: 'boundary' }
            expect(await request.steering!.receive()).toEqual([])
            if (ending === 'stream-error') {
              yield { type: 'error', code: 'stream_failed', message: 'Disconnected.', retryable: false }
              return
            }
            if (ending === 'incomplete') {
              yield { type: 'done', nextAction: 'incomplete',
                outcome: { status: 'incomplete', reason: 'provider_hosted_activity_incomplete', message: 'Stopped.', retryable: false } }
              return
            }
            if (ending !== 'answer') {
              yield { type: 'tool_call', call: { id: 'call', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
              yield { type: 'done', nextAction: 'host_tools' }
              return
            }
          }
          yield { type: 'text_delta', delta: 'Done.' }
          yield { type: 'done' }
        } },
      })
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({
        sessionId: 's', message: [text('Start.')], signal: controller.signal,
        receiveSteering: () => pending ? [input] : [], subscribeSteering: () => () => {},
      })) {
        if (event.type === 'input_accepted') pending = false
        events.push(event)
      }
      if (ending !== 'stream-error') expect(events.filter(event => event.type === 'turn_failed').map(event => event.message)).toEqual([])
      expect(events.at(-1)?.type).toBe(ending === 'cancel-tool' ? 'turn_cancelled' : ending === 'stream-error' ? 'turn_failed' : 'turn_completed')
      expect(events.filter(event => event.type === 'steering')).toHaveLength(0)
      expect(events.filter(event => event.type === 'input_accepted')).toHaveLength(1)
      expect((await core.getSession('s'))?.messages.filter(message => message.id === input.id))
        .toMatchObject([{ content: input.message, metadata: input.metadata }])
      expect(samples).toHaveLength(ending === 'answer' || ending === 'failed-tool' ? 2 : 1)
      expect(execute).toHaveBeenCalledTimes(ending.endsWith('-tool') ? 1 : 0)
    })

  it.each(['boundary', 'deferred'] as const)('acknowledges only durable %s claims if the next checkpoint is interrupted', async status => {
    for (const ending of ['failed', 'cancelled', 'storage-error'] as const) {
      const controller = new AbortController()
      const pending: HarnessSteeringInput[] = []
      const storage = createInMemoryHarnessStorage()
      const core = createHarnessCore({
        storage: {
          load: id => storage.load(id), delete: (id, rev) => storage.delete(id, rev), list: () => storage.list(),
          save: async (session, rev) => {
            if (ending === 'storage-error' && session.messages.some(m => m.id === 'claimed')) throw new Error('disk unavailable')
            await storage.save(session, rev)
          },
        },
        model: { async *stream(request) {
          pending.push({ id: 'claimed', message: [text('Change route.')] })
          const inputs = await request.steering!.receive()
          if (status === 'deferred') yield { type: 'steering', inputs, status: 'accepted' }
          yield { type: 'steering', inputs, status }
          pending.push({ id: 'ordinary', message: [text('One more thing.')] })
          yield { type: 'text_delta', delta: 'First answer.' }
          yield { type: 'done' }
        } },
      })
      const events: HarnessEvent[] = []
      const run = collectEvents(core.runTurn({
        sessionId: 's', message: [text('Start.')], signal: controller.signal,
        receiveSteering: () => pending.splice(0), subscribeSteering: () => () => {},
        lifecycle: { beforeModelRequest({ session }) {
          if (session.messages.some(m => m.id === 'claimed')) {
            if (ending === 'cancelled') controller.abort()
            else throw new Error('Cannot prepare the next request.')
          }
          return []
        } },
      }), events)
      if (ending === 'storage-error') {
        await expect(run).rejects.toThrow('disk unavailable')
        expect(events.some(event => event.type === 'input_accepted')).toBe(false)
        continue
      }
      await run
      expect(events.at(-1)?.type).toBe('turn_' + ending)
      expect(events.filter(event => event.type === 'input_accepted').map(event => event.inputMessage.id)).toEqual(['claimed'])
      const session = decodeHarnessSessionSnapshot(await core.getSession('s'))
      expect(session.turns[0]?.steeringMessageIds).toEqual(['claimed', 'ordinary'])
      expect(session.turns[0]?.samplingCheckpoint?.messageIds).not.toContain('claimed')
    }
  })

  it('retains an accepted input once if the parent fails validation after a deferred handoff', async () => {
    const inputs = [{ id: 'correction', message: [text('Take the other route.')] }]
    const core = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'steering', inputs, status: 'accepted' }
          yield { type: 'steering', inputs, status: 'deferred' }
          yield { type: 'error', code: 'invalid_parent', message: 'Invalid terminal output.', retryable: false }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 's', message: [text('Start.')] }))
    expect(events.at(-1)?.type).toBe('turn_failed')
    expect(events.filter(event => event.type === 'steering').map(event => event.status)).toEqual(['accepted'])
    expect(events.filter(event => event.type === 'input_accepted')).toHaveLength(1)
    const session = await core.getSession('s')
    expect(session?.turns[0]?.steeringMessageIds).toEqual(['correction'])
    expect(session?.messages.filter(entry => entry.id === 'correction')).toMatchObject([{ content: inputs[0]!.message }])
  })

  it('accepts a rejected live input once even if a mailbox reoffers it before the durable receipt', async () => {
    const correction: HarnessSteeringInput = { id: 'mail', message: [text('Use the updated schedule.')] }
    let pending = false
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            pending = true
            const entries = await request.steering!.receive()
            expect(entries).toEqual([correction])
            yield { type: 'steering', inputs: entries, status: 'failed' }
            expect(await request.steering!.receive()).toEqual([])
          }
          yield { type: 'text_delta', delta: 'Done.' }
          yield { type: 'done' }
        },
      },
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 's',
      message: [text('Plan.')],
      receiveSteering: () => (pending ? [correction] : []),
      subscribeSteering: () => () => {},
    })) {
      if (event.type === 'input_accepted') pending = false
      events.push(event)
    }
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter((event) => event.type === 'input_accepted')).toHaveLength(1)
    expect(requests).toHaveLength(2)
    expect((await core.getSession('s'))?.turns[0]?.steeringMessageIds).toEqual(['mail'])
  })

  it('requires explicit permission to continue an interrupted turn without duplicating input or replaying tools', async () => {
    const storage = createInMemoryHarnessStorage()
    const abort = new AbortController()
    let calls = 0
    let samples = 0
    const core = createHarnessCore({
      storage,
      tools: [{
        name: 'effect',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => { calls += 1; abort.abort(); return completedResult('effect done') },
      }],
      model: {
        async *stream() {
          samples += 1
          if (samples === 1) yield { type: 'tool_call', call: { id: 'once', name: 'effect', arguments: {}, argumentsJson: '{}' } }
          else yield { type: 'text_delta', delta: 'Reviewed the interrupted history.' }
          yield { type: 'done' }
        },
      },
    })
    await collectEvents(core.runTurn({ sessionId: 'resume', inputMessageId: 'user', message: [text('work')], signal: abort.signal }))
    const stopped = (await core.getSession('resume'))!
    expect(stopped.turns[0]?.status).toBe('cancelled')
    await expect(collectEvents(core.runTurn({ sessionId: 'resume', message: [text('work')], continueFromTurnId: stopped.turns[0]!.id }))).rejects.toThrow()
    await collectEvents(core.runTurn({
      sessionId: 'resume',
      message: [text('work')],
      continueFromTurnId: stopped.turns[0]!.id,
      allowInterruptedContinuation: true,
    }))
    const finished = decodeHarnessSessionSnapshot(await core.getSession('resume'))
    expect(finished.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(finished.turns.at(-1)).toMatchObject({ status: 'completed', continuationOf: stopped.turns[0]!.id })
    expect(calls).toBe(1)
    expect(samples).toBe(2)
  })

  it('waits for Provider continuations or tool batches before accepting steering, and resamples within the same turn', async () => {
    const contPending: HarnessSteeringInput[] = []
    const contRequests: HarnessModelRequest[] = []
    const contCore = createHarnessCore({
      model: {
        async *stream(request) {
          contRequests.push(request)
          if (contRequests.length === 1) {
            contPending.push({ id: 'steer', message: [text('follow up')] })
            yield { type: 'provider_continuation', continuation: { schemaVersion: 1, provider: 'test', protocol: 'test', data: { pending: true } } }
            yield { type: 'done', nextAction: 'provider_continuation' }
          } else {
            yield { type: 'text_delta', delta: 'settled' }
            yield { type: 'done' }
          }
        },
      },
    })
    await collectEvents(contCore.runTurn({ sessionId: 's', message: [text('initial')], receiveSteering: () => contPending.splice(0) }))
    expect(contRequests).toHaveLength(3)
    expect(contRequests[1]?.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(contRequests[2]?.messages.filter((message) => message.role === 'user')).toHaveLength(2)

    // Steering after a final answer samples again within the same durable turn.
    const answerPending: HarnessSteeringInput[] = []
    const answerRequests: HarnessModelRequest[] = []
    const answerCore = createHarnessCore({
      storage: createInMemoryHarnessStorage(),
      model: {
        async *stream(request) {
          answerRequests.push(request)
          if (answerRequests.length === 1) answerPending.push({ id: 'steer', message: [text('also check B')] })
          yield { type: 'text_delta', delta: answerRequests.length === 1 ? 'A checked.' : 'B checked.' }
          yield { type: 'done' }
        },
      },
    })
    const answerEvents = await collectEvents(answerCore.runTurn({
      sessionId: 's',
      inputMessageId: 'initial',
      assistantMessageId: 'final',
      message: [text('check A')],
      receiveSteering: () => answerPending.splice(0),
    }))
    expect(answerRequests).toHaveLength(2)
    expect(new Set(answerRequests.map((request) => request.turnId)).size).toBe(1)
    expect(answerRequests[1]?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    const accepted = answerEvents.find((event) => event.type === 'input_accepted')
    if (accepted?.type !== 'input_accepted') throw new Error('Missing receipt')
    expect(accepted.session.turns[0]?.samplingCheckpoint?.messageIds).toContain('steer')
    const snapshot = decodeHarnessSessionSnapshot(await answerCore.getSession('s'))
    expect(snapshot.turns[0]?.steeringMessageIds).toEqual(['steer'])
    expect(snapshot.messages.map((message) => message.id)).toEqual(['initial', expect.any(String), 'steer', 'final'])
    expect(snapshot.turns[0]?.outputMessageIds).not.toContain('steer')

    // Steering waits for every tool result and never splits a tool batch.
    const toolPending: HarnessSteeringInput[] = []
    const toolRequests: HarnessModelRequest[] = []
    const toolCore = createHarnessCore({
      tools: [{
        name: 'check',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => { toolPending.push({ id: 'steer', message: [text('new instruction')] }); return completedResult('tool result') },
      }],
      model: {
        async *stream(request) {
          toolRequests.push(request)
          if (toolRequests.length === 1) yield { type: 'tool_call', call: { id: 'call', name: 'check', arguments: {}, argumentsJson: '{}' } }
          else yield { type: 'text_delta', delta: 'done' }
          yield { type: 'done' }
        },
      },
    })
    const toolEvents = await collectEvents(toolCore.runTurn({ sessionId: 's', message: [text('start')], receiveSteering: () => toolPending.splice(0) }))
    expect(toolRequests[1]?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'user'])
    expect(toolEvents.findIndex((event) => event.type === 'input_accepted'))
      .toBeGreaterThan(toolEvents.findIndex((event) => event.type === 'tool_result'))
    decodeHarnessSessionSnapshot(await toolCore.getSession('s'))
  })

  it('folds late steering into the prepared tool continuation before committing the sample', async () => {
    const pending: HarnessSteeringInput[] = []
    const requests: HarnessModelRequest[] = []
    const execute = vi.fn(() => completedResult('result'))
    const prepare = vi.fn(() => {
      if (requests.length === 1) {
        for (const id of ['one', 'two']) pending.push({ id, message: [text('again')] })
      }
      return []
    })
    const core = createHarnessCore({
      config: { toolLoop: { maxModelTurns: 2 } },
      tools: [{ name: 'lookup', inputSchema: emptySchema, execute, isAvailable: ({ session }) => !session.messages.some(m => m.id === 'two') }],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) yield { type: 'tool_call', call: { id: 'first', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
          else yield { type: 'text_delta', delta: 'done' }
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({
      sessionId: 'late', message: [text('initial')], receiveSteering: () => pending.splice(0),
      lifecycle: {
        beforeModelRequest: prepare,
        finalizeModelRequest: ({ session }) => session.messages.at(-1)?.id === 'two'
          ? [{ label: 'policy', content: [text('replan')] }] : [],
      },
    }))
    expect(requests[1]?.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'user'])
    expect(requests[1]?.tools).toEqual([])
    expect(requests[1]?.context[0]?.content).toEqual([text('replan')])
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(events.at(-1)?.type).toBe('turn_completed')
    const receipts = events.filter(e => e.type === 'input_accepted')
    expect(receipts.map(e => e.inputMessage.id)).toEqual(['one', 'two'])
    expect(receipts[0]?.session.turns.at(-1)?.samplingCheckpoint?.messageIds.slice(-2)).toEqual(['one', 'two'])
  })

  it('does not acknowledge failed durable steering commits or consume pending steering after abort', async () => {
    const storage = createInMemoryHarnessStorage()
    const observed: HarnessEvent[] = []
    const core = createHarnessCore({
      storage: {
        load: (id) => storage.load(id), delete: (id, rev) => storage.delete(id, rev), list: () => storage.list(),
        save: async (snapshot, rev) => {
          if (snapshot.messages.some((m) => m.id === 'steer')) throw new Error('disk unavailable')
          await storage.save(snapshot, rev)
        },
      },
      model: { async *stream() { yield { type: 'done' } } },
    })
    await expect(collectEvents(core.runTurn({
      sessionId: 's', message: [text('start')], receiveSteering: () => [{ id: 'steer', message: [text('new')] }],
    }), observed)).rejects.toThrow('disk unavailable')
    expect(observed.some((e) => e.type === 'input_accepted')).toBe(false)
    expect((await storage.load('s'))?.messages.map((m) => m.id)).not.toContain('steer')

    const abort = new AbortController()
    let polls = 0
    const abortCore = createHarnessCore({ model: { async *stream() { abort.abort(); yield { type: 'text_delta', delta: 'partial' } } } })
    const abortEvents = await collectEvents(abortCore.runTurn({
      sessionId: 's', message: [text('start')], signal: abort.signal, receiveSteering: () => { polls += 1; return [] },
    }))
    expect(polls).toBe(1)
    expect(abortEvents.at(-1)?.type).toBe('turn_cancelled')
    expect(abortEvents.some((e) => e.type === 'input_accepted')).toBe(false)
  })
})

describe('async conversation work', () => {
  const asyncCall = (id: string, name = id, async = false) => ({ id, name, arguments: {}, argumentsJson: '{}', ...(async ? { async } : {}) })

  it('pairs the first matching result before an id is redeclared and preserves an incomplete mixed batch', () => {
    const assistant = (...toolCalls: ReturnType<typeof asyncCall>[]) => ({ role: 'assistant' as const, content: [], toolCalls })
    const tool = (id: string, name: string) => ({
      role: 'tool' as const, content: [], toolResult: { callId: id, toolName: name, status: 'completed' as const, isError: false },
    })
    const before = assistant(asyncCall('again', 'old', true))
    const wrong = tool('again', 'other')
    const current = assistant(asyncCall('again', 'new', true))
    const partial = assistant(asyncCall('child', 'read', true), asyncCall('missing', 'read'))
    const olderName = tool('again', 'old'), match = tool('again', 'new'), duplicate = tool('again', 'new'), child = tool('child', 'read')
    const projection = synchronousToolHistoryWithTurnStart([before, wrong, current, partial, olderName, match, duplicate, child], 4)
    expect(projection.turnStartMessageIndex).toBe(5)
    expect(projection.messages).toEqual([before, wrong, assistant(asyncCall('again', 'new')), match, partial, olderName, duplicate, child])
    expect(projection.messages[3]).toBe(match)
    expect(projection.messages[6]).toBe(duplicate)
  })

  it.each(['first', 'timeout', 'mixed'] as const)('can wait for just one result without cancelling the remaining work (%s)', async (mode) => {
    const a = deferred<HarnessToolResult>()
    const b = deferred<HarnessToolResult>()
    const events: HarnessEvent[] = []
    let samples = 0
    const wait = vi.fn(async (context: Parameters<HarnessTool['execute']>[0]) => {
      const outcome = await context.waitForTools!(undefined, { until: 'first', ...(mode === 'timeout' && { timeoutSeconds: 0 }) })
      return completedResult(outcome.status)
    })
    const core = createHarnessCore({
      tools: [
        { name: 'slow', inputSchema: emptySchema, async: true, executionKind: 'interaction', execute: (ctx) => (ctx.callId === 'a' ? a.promise : b.promise) },
        { name: 'wait', inputSchema: emptySchema, executionKind: 'interaction', execute: wait },
        { name: 'other', inputSchema: emptySchema, execute: () => completedResult('independent') },
      ],
      model: {
        capabilities: { toolCalls: true, reasoning: true, asyncToolCalls: true },
        async *stream() {
          if (++samples === 1) {
            yield { type: 'tool_call', call: asyncCall('a', 'slow', true) }
            yield { type: 'tool_call', call: asyncCall('b', 'slow', true) }
          } else if (samples === 2) {
            yield { type: 'tool_call', call: asyncCall('wait') }
            if (mode === 'mixed') yield { type: 'tool_call', call: asyncCall('other') }
          } else yield { type: 'text_delta', delta: 'Continuing' }
          yield { type: 'done' }
        },
      },
    })
    for await (const event of core.runTurn({ sessionId: mode, message: [text('Start')] })) {
      events.push(event)
      if (event.type === 'tools_waiting' && samples === 2) a.resolve(completedResult('one'))
      if (event.type === 'tool_result' && event.call.name === 'wait') {
        expect(event.result.content).toEqual([text(mode === 'first' ? 'completed' : 'interrupted')])
        expect(events.some((entry) => entry.type === 'tool_result' && entry.call.id === 'b')).toBe(false)
        a.resolve(completedResult('one'))
        b.resolve(completedResult('two'))
      }
    }
    expect(wait).toHaveBeenCalledOnce()
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter((event) => event.type === 'tool_result' && event.call.name === 'slow')).toHaveLength(2)
  })

  it('continues independent work while an async sibling is pending and delivers results or failures without retry', async () => {
    const answer = deferred<HarnessToolResult>()
    const requests: HarnessModelRequest[] = []
    const edit = vi.fn(() => completedResult('Saved'))
    const core = createHarnessCore({
      tools: [
        { name: 'ask', async: true, executionKind: 'interaction', inputSchema: emptySchema, execute: () => answer.promise },
        { name: 'edit', inputSchema: emptySchema, execute: edit },
      ],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: asyncCall('question', 'ask', true) }
            yield { type: 'tool_call', call: asyncCall('edit') }
          } else if (requests.length === 2) {
            yield { type: 'text_delta', delta: 'Independent research.' }
          } else {
            expect(request.messages.filter((message) => message.toolResult?.callId === 'question')).toMatchObject([{ content: [text('Engineers')] }])
            yield { type: 'text_delta', delta: 'Report for engineers.' }
          }
          yield { type: 'done' }
        },
      },
    })
    const events: HarnessEvent[] = []
    const running = collectEvents(core.runTurn({ sessionId: 'async', message: [text('Write a report')] }), events)
    try {
      await vi.waitFor(() => expect(events.some((event) => event.type === 'tools_waiting')).toBe(true))
      expect(edit).toHaveBeenCalledOnce()
      expect(requests[1]!.messages.some((message) => message.toolResult?.callId === 'question')).toBe(false)
      expect(events.some((event) => event.type === 'turn_completed')).toBe(false)
      answer.resolve(completedResult('Engineers'))
      await running
      expect(events.at(-1)?.type).toBe('turn_completed')
      const saved = await core.getSession('async')
      expect(decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(saved)))).toEqual(saved)
      expect(saved?.messages.filter((message) => message.toolResult?.callId === 'question')).toHaveLength(1)
    } finally {
      answer.resolve(completedResult('cleanup'))
      await running
    }

    // Async failure continues the model as indeterminate without retrying execution.
    const failExec = vi.fn(async () => { throw new Error('Lookup failed') })
    let sample = 0
    const failCore = createHarnessCore({
      tools: [{ name: 'lookup', async: true, inputSchema: emptySchema, execute: failExec }],
      model: {
        async *stream(request) {
          if (++sample === 1) yield { type: 'tool_call', call: asyncCall('lookup', 'lookup', true) }
          else if (!request.messages.some((message) => message.toolResult)) yield { type: 'text_delta', delta: 'Doing other work.' }
          else {
            expect(request.messages.find((message) => message.toolResult)?.toolResult?.status).toBe('indeterminate')
            yield { type: 'text_delta', delta: 'Explaining failure and continuing.' }
          }
          yield { type: 'done' }
        },
      },
    })
    const failEvents = await collectEvents(failCore.runTurn({ sessionId: 'failure', message: [text('Lookup')] }))
    expect(failEvents.at(-1)?.type).toBe('turn_completed')
    expect(failExec).toHaveBeenCalledOnce()
  })

  it('retains incomplete Provider outcomes, async messages, and handles mid-generation results or user stop', async () => {
    let incompleteSample = 0
    const incompleteCore = createHarnessCore({
      tools: [{ name: 'ask', async: true, executionKind: 'interaction', inputSchema: emptySchema, execute: () => new Promise(() => {}) }],
      model: {
        async *stream() {
          if (++incompleteSample === 1) { yield { type: 'tool_call', call: asyncCall('ask', 'ask', true) }; yield { type: 'done' } }
          else yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_hosted_activity_incomplete', retryable: true } }
        },
      },
    })
    const incompleteEvents = await collectEvents(incompleteCore.runTurn({
      sessionId: 'incomplete',
      assistantMessageId: 'terminal',
      message: [text('Work')],
    }))
    expect(incompleteEvents.at(-1)).toMatchObject({ type: 'turn_completed', outcome: { reason: 'provider_hosted_activity_incomplete' } })
    expect((await incompleteCore.getSession('incomplete'))?.messages.at(-1)?.id).toBe('terminal')
    expect(incompleteEvents.filter((event) => event.type === 'tool_result')).toHaveLength(1)

    // Result arriving during independent generation triggers another sample before completing.
    const genAnswer = deferred<HarnessToolResult>()
    const generation = deferred()
    const genRequests: HarnessModelRequest[] = []
    const genCore = createHarnessCore({
      tools: [{ name: 'ask', async: true, executionKind: 'interaction', inputSchema: emptySchema, execute: () => genAnswer.promise }],
      model: {
        capabilities: { toolCalls: true, reasoning: true, asyncToolCalls: true },
        async *stream(request) {
          genRequests.push(request)
          if (genRequests.length === 1) yield { type: 'tool_call', call: asyncCall('ask', 'ask', true) }
          else if (genRequests.length === 2) {
            genAnswer.resolve(completedResult('Actual answer'))
            await generation.promise
            yield { type: 'text_delta', delta: 'Independent section.' }
          } else {
            expect(request.messages.find((message) => message.toolResult?.callId === 'ask')?.content).toEqual([text('Actual answer')])
            yield { type: 'text_delta', delta: 'Final answer incorporates the result.' }
          }
          yield { type: 'done' }
        },
      },
    })
    const genEvents: HarnessEvent[] = []
    for await (const event of genCore.runTurn({ sessionId: 'during-generation', message: [text('Work')] })) {
      genEvents.push(event)
      if (event.type === 'tool_result') generation.resolve()
    }
    expect(genRequests).toHaveLength(3)
    expect(genEvents.at(-1)?.type).toBe('turn_completed')

    // Async emitted assistant messages stay separate from turn completion and retain history.
    let notifySample = 0
    const notifyCore = createHarnessCore({
      tools: [{
        name: 'notify',
        inputSchema: emptySchema,
        execute: async (context) => {
          await context.emitMessage!('The first result is ready; work continues.')
          return completedResult('accepted')
        },
      }],
      model: {
        async *stream() {
          if (++notifySample === 1) yield { type: 'tool_call', call: asyncCall('notify') }
          else yield { type: 'text_delta', delta: 'All work finished.' }
          yield { type: 'done' }
        },
      },
    })
    const notifyEvents = await collectEvents(notifyCore.runTurn({ sessionId: 'message', message: [text('Work')] }))
    expect(notifyEvents.find((event) => event.type === 'assistant_message')).toMatchObject({
      message: { delivery: 'async', content: [text('The first result is ready; work continues.')] },
    })
    expect(notifyEvents.at(-1)?.type).toBe('turn_completed')
    const notifySnapshot = await notifyCore.getSession('message')
    expect(decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(notifySnapshot)))).toEqual(notifySnapshot)

    // User stop while waiting ignores late async answer.
    const stopAnswer = deferred<HarnessToolResult>()
    const stopController = new AbortController()
    const stopExec = vi.fn(() => stopAnswer.promise)
    let stopSample = 0
    const stopCore = createHarnessCore({
      tools: [{ name: 'ask', async: true, executionKind: 'interaction', inputSchema: emptySchema, execute: stopExec }],
      model: {
        async *stream() {
          if (++stopSample === 1) yield { type: 'tool_call', call: asyncCall('ask', 'ask', true) }
          else yield { type: 'text_delta', delta: 'Waiting for an answer.' }
          yield { type: 'done' }
        },
      },
    })
    const stopEvents: HarnessEvent[] = []
    const stopping = collectEvents(stopCore.runTurn({ sessionId: 'stop', message: [text('Work')], signal: stopController.signal }), stopEvents)
    await vi.waitFor(() => expect(stopEvents.some((event) => event.type === 'tools_waiting')).toBe(true))
    stopController.abort()
    await stopping
    expect(stopEvents.at(-1)?.type).toBe('turn_cancelled')
    const stoppedSnap = await stopCore.getSession('stop')
    stopAnswer.resolve(completedResult('Late answer'))
    await Promise.resolve()
    expect(await stopCore.getSession('stop')).toEqual(stoppedSnap)
    expect(stopExec).toHaveBeenCalledOnce()
  })

  it('holds unnamed calls on opt-in tools without changing native async history', async () => {
    const core = createHarnessCore({
      tools: [{ name: 'lookup', async: true, asyncSampling: 'named', inputSchema: emptySchema,
        execute: async () => ({ status: 'completed' as const, content: [text('result')] }) }],
      model: { capabilities: { toolCalls: true, asyncToolCalls: true, reasoning: false }, async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const call = request.messages.find(row => row.toolCalls)?.toolCalls?.[0]
        if (!call) {
          yield { type: 'tool_call', call: { id: 'one', name: 'lookup', async: true, arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        expect(call.async).toBe(true)
        expect(request.messages.at(-1)?.toolResult?.callId).toBe('one')
        yield { type: 'text_delta', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      } },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 'no-handle', message: [text('test')] }))
    expect(events.at(-1)?.type, JSON.stringify(events.at(-1))).toBe('turn_completed')
  })

  it.each(['first', 'all'] as const)('wakes a %s dependency wait for new user input without cancelling the pending question', async (mode) => {
    const answer = deferred<HarnessToolResult>()
    let notify = () => {}
    let queued = false
    let received = false
    let sample = 0
    const core = createHarnessCore({
      tools: [
        { name: 'ask', async: true, executionKind: 'interaction', inputSchema: emptySchema, execute: () => answer.promise },
        {
          name: 'wait',
          executionKind: 'interaction',
          inputSchema: emptySchema,
          execute: async (context) => ({
            status: 'completed',
            content: [text(JSON.stringify(await context.waitForTools!(undefined, mode === 'first' ? { until: 'first' } : undefined)))],
          }),
        },
      ],
      model: {
        capabilities: { toolCalls: true, reasoning: true, asyncToolCalls: true },
        async *stream(request) {
          if (++sample === 1) yield { type: 'tool_call', call: asyncCall('ask', 'ask', true) }
          else if (sample === 2) yield { type: 'tool_call', call: asyncCall('wait') }
          else if (sample === 3) {
            expect(request.messages.find((message) => message.toolResult?.callId === 'wait')?.content)
              .toEqual([text('{"status":"interrupted","callIds":["ask"]}')])
            expect(request.messages.some((message) => message.content.some((part) => part.type === 'text' && part.text === 'New direction'))).toBe(true)
            answer.resolve(completedResult('Answer arrives later'))
            yield { type: 'text_delta', delta: 'Following your update.' }
          } else yield { type: 'text_delta', delta: 'Finished.' }
          yield { type: 'done' }
        },
      },
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'steered-wait',
      message: [text('Work')],
      subscribeSteering: (_session, listener) => { notify = listener; return () => {} },
      receiveSteering: () => (queued && !received ? (received = true, [{ id: 'correction', message: [text('New direction')] }]) : []),
    })) {
      events.push(event)
      if (event.type === 'tools_waiting' && !queued) { queued = true; notify() }
    }
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.find((event) => event.type === 'tool_result' && event.call.id === 'ask')).toMatchObject({ result: { status: 'completed' } })
  })

  it.each(['clean', 'failed'] as const)('closes a pending model read after an async settlement with %s provider cleanup', async (cleanup) => {
    const answer = deferred<HarnessToolResult>()
    let samples = 0
    let cleanups = 0
    const core = createHarnessCore({
      tools: [{ name: 'ask', async: true, executionKind: 'interaction', inputSchema: emptySchema, execute: () => answer.promise }],
      model: {
        capabilities: { toolCalls: true, reasoning: false, asyncToolCalls: true },
        stream(request) {
          if (++samples === 1) {
            return (async function* () {
              yield { type: 'tool_call' as const, call: asyncCall('ask', 'ask', true) }
              yield { type: 'done' as const }
            })()
          }
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  answer.resolve(completedResult('Answered during sampling.'))
                  await new Promise<void>((resolve) => request.signal.addEventListener('abort', () => resolve(), { once: true }))
                  return { done: true, value: undefined }
                },
                async return() {
                  cleanups += 1
                  if (cleanup === 'failed') throw new Error('Provider cleanup failed.')
                  return { done: true, value: undefined }
                },
              }
            },
          }
        },
      },
    })
    const sessionId = 'return-during-async-settlement'
    const iterator = core.runTurn({ sessionId, message: [text('Work')] })[Symbol.asyncIterator]()
    while (true) {
      const next = await iterator.next()
      if (next.done) throw new Error('The asynchronous result never arrived.')
      if (next.value.type === 'tool_result') break
    }
    const returned = await iterator.return!()
    if (cleanup === 'clean') expect(returned).toEqual({ done: true, value: undefined })
    else expect(returned).toMatchObject({ done: false, value: { type: 'turn_failed', code: 'model_stream_cleanup_failed' } })
    expect(await iterator.next()).toEqual({ done: true, value: undefined })
    expect(cleanups).toBe(1)
    expect(samples).toBe(2)
    expect(core.cancelTurn(sessionId)).toBe(false)
    const snapshot = await core.getSession(sessionId)
    expect(snapshot?.turns.at(-1)?.status).toBe(cleanup === 'clean' ? 'cancelled' : 'failed')
    expect(snapshot?.messages.filter((message) => message.toolResult)).toMatchObject([{
      content: [text('Answered during sampling.')],
      toolResult: { callId: 'ask', status: 'completed' },
    }])
  })

  it('recovers a process interruption without duplicating an async result beyond intervening output', async () => {
    const snapshot: HarnessSessionSnapshot = decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'recovery',
      revision: 4,
      createdAt: 1,
      updatedAt: 4,
      contextCheckpoints: [],
      messages: [
        { id: 'u', role: 'user', content: [text('Work')], createdAt: 1 },
        { id: 'a', role: 'assistant', content: [], toolCalls: [asyncCall('answered', 'ask', true), asyncCall('pending', 'ask', true)], createdAt: 2 },
        { id: 'b', role: 'assistant', content: [text('Independent work')], createdAt: 3 },
        { id: 'r', role: 'tool', content: [text('Actual answer')], toolResult: { callId: 'answered', toolName: 'ask', status: 'completed', isError: false }, createdAt: 4 },
      ],
      turns: [{ id: 't', inputMessageId: 'u', outputMessageIds: ['a', 'b', 'r'], status: 'running', runtimeId: 'old', startedAt: 1 }],
    })
    let saved = snapshot
    const storage: HarnessStorage = { load: async () => saved, list: async () => [saved], delete: async () => {}, save: async (next) => { saved = next } }
    const core = createHarnessCore({ storage, model: { async *stream() { yield { type: 'done' } } } })
    const recovered = await core.recoverSession('recovery')
    expect(recovered?.messages.filter((message) => message.toolResult?.callId === 'answered')).toHaveLength(1)
    expect(recovered?.messages.find((message) => message.toolResult?.callId === 'pending')?.toolResult?.status).toBe('indeterminate')
    expect(recovered?.turns[0]?.status).toBe('failed')
  })
})
