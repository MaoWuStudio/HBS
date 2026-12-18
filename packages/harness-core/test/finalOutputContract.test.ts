// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  createHarnessCore,
  decodeHarnessMessage,
  DEFAULT_HARNESS_CONFIG,
  projectModelMessages,
  snapshotHarnessFinalOutput,
  snapshotHarnessFinalOutputContract,
  type HarnessEvent,
  type HarnessFinalOutputContract,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessModelEvent,
} from '../src/index.js'

const text = (value: string) => Object.freeze({ type: 'text' as const, text: value })

const routeSchema = () => ({
  type: 'object' as const,
  additionalProperties: false as const,
  properties: {
    route: {
      type: 'string' as const,
      minLength: 1,
    },
    distance: {
      type: 'integer' as const,
      minimum: 0,
    },
  },
  required: ['route', 'distance'],
})

function routeContract(): HarnessFinalOutputContract {
  return {
    name: 'route_result',
    jsonSchema: routeSchema(),
  }
}

async function collect(events: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const collected: HarnessEvent[] = []
  for await (const event of events) collected.push(event)
  return collected
}

function eventTypes(events: readonly HarnessEvent[]): HarnessEvent['type'][] {
  return events.map((event) => event.type)
}

describe('provider-neutral structured final output', () => {
  it('uses only caller-admitted tools before a final JSON answer when the contract explicitly permits investigation', async () => {
    const requests: HarnessModelRequest[] = []
    let executions = 0
    const model: HarnessModel = { capabilities: { toolCalls: true, reasoning: false, finalOutputJsonSchema: true }, async *stream(request) {
      requests.push(request)
      expect(request.finalOutput).toEqual({ ...routeContract(), toolMode: 'available' })
      expect(request.tools.map(tool => tool.name)).toEqual(['lookup'])
      if (requests.length === 1) {
        yield { type: 'tool_call_delta', callId: 'lookup-route', name: 'lookup', argumentsDelta: '{}' }
        yield { type: 'tool_call', call: { id: 'lookup-route', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(request.messages.at(-1)?.content).toEqual([text('Observed route: left, distance 2')])
        yield { type: 'final_output', value: { route: 'left', distance: 2 } }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const core = createHarnessCore({ model, tools: [{ name: 'lookup', description: 'Read a route.', inputSchema: { type: 'object', properties: {} }, execute: () => {
      executions += 1
      return { status: 'completed', content: [text('Observed route: left, distance 2')] }
    } }] })
    const events = await collect(core.runTurn({ sessionId: 'investigate-final-json', message: [text('Read the route and return JSON.')], finalOutput: { ...routeContract(), toolMode: 'available' } }))
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
    expect(executions).toBe(1)
    expect(requests).toHaveLength(2)
    expect(events.find(event => event.type === 'final_output')).toMatchObject({ output: { canonicalJson: '{"distance":2,"route":"left"}' } })
    const session = await core.getSession('investigate-final-json')
    expect(session?.messages.at(-1)?.finalOutput?.contract).toEqual({ ...routeContract(), toolMode: 'available' })
  })

  it.each(['stop hook', 'steering'] as const)('publishes only the durably completed answer after %s requests another sample', async boundary => {
    const sessionId = 'revise-' + boundary
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = {
      capabilities: { toolCalls: false, reasoning: false, finalOutputJsonSchema: true },
      async *stream(request) {
        requests.push(request)
        yield { type: 'final_output', value: { route: requests.length === 1 ? 'draft' : 'final', distance: 2 } }
        yield { type: 'done' }
      },
    }
    const core = createHarnessCore({ model })
    let revised = false
    const receipts: string[] = []
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId, message: [text('Find a route.')], finalOutput: routeContract(),
      lifecycle: {
        beforeStop({ lastAssistantText }) {
          if (boundary !== 'stop hook' || revised) return []
          expect(lastAssistantText).toBe('{"distance":2,"route":"draft"}')
          revised = true
          return [{ id: 'review', content: [text('Revise the route.')] }]
        },
      },
      receiveSteering() {
        if (boundary !== 'steering' || requests.length !== 1 || revised) return []
        revised = true
        return [{ id: 'steer', message: [text('Revise the route.')] }]
      },
    })) {
      events.push(event)
      if (event.type === 'final_output') {
        receipts.push(event.output.canonicalJson)
        expect((await core.getSession(sessionId))?.turns.at(-1)?.status).toBe('completed')
      }
    }
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
    expect(receipts).toEqual(['{"distance":2,"route":"final"}'])
    expect(requests).toHaveLength(2)
    expect(requests[1]!.messages).toContainEqual(expect.objectContaining({
      role: 'assistant', content: [text('{"distance":2,"route":"draft"}')],
    }))
    const snapshot = await core.getSession(sessionId)
    expect(snapshot?.messages.flatMap(message => message.finalOutput?.canonicalJson ?? [])).toEqual(receipts)
  })

  it('does not execute a tool when one Provider response mixes a final decision with tool calls', async () => {
    let executions = 0
    const core = createHarnessCore({ config: { retry: { maxAttempts: 1 } }, model: { capabilities: { toolCalls: true, reasoning: false, finalOutputJsonSchema: true }, async *stream() {
      yield { type: 'tool_call', call: { id: 'mixed-lookup', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
      yield { type: 'final_output', value: { route: 'left', distance: 2 } }
      yield { type: 'done', finishReason: 'stop' }
    } }, tools: [{ name: 'lookup', description: 'Read a route.', inputSchema: { type: 'object', properties: {} }, execute: () => { executions += 1; return { status: 'completed', content: [] } } }] })
    const events = await collect(core.runTurn({ sessionId: 'mixed-final-json', message: [text('Read then answer.')], finalOutput: { ...routeContract(), toolMode: 'available' } }))
    expect(executions).toBe(0)
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'final_output_tool_call_conflict' })
    expect(events.some(event => event.type === 'final_output')).toBe(false)
  })

  it('snapshots one strict, deeply immutable object-schema contract', () => {
    const mutableSchema = routeSchema()
    const input = { name: 'route_result', jsonSchema: mutableSchema }
    const snapshot = snapshotHarnessFinalOutputContract(input)
    if (snapshot === undefined) throw new Error('Expected a contract snapshot.')

    input.name = 'mutated'
    mutableSchema.properties.route.minLength = 99

    expect(snapshot).toEqual({
      name: 'route_result',
      jsonSchema: routeSchema(),
    })
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.jsonSchema)).toBe(true)
    expect(Object.isFrozen(snapshot.jsonSchema.properties)).toBe(true)
    expect(Object.isFrozen(snapshot.jsonSchema.properties.route)).toBe(true)

    expect(() => snapshotHarnessFinalOutputContract({
      name: 'unsafe',
      jsonSchema: {
        type: 'object',
        properties: {},
        anyOf: [],
      } as never,
    })).toThrow(/anyOf: must be a non-empty array/u)
    expect(snapshotHarnessFinalOutputContract({
      name: 'large_description_' + 'x'.repeat(80),
      jsonSchema: {
        type: 'object',
        description: 'x'.repeat(70_000),
        properties: {},
      },
      toolMode: undefined,
    } as unknown as HarnessFinalOutputContract)).toEqual({
      name: 'large_description_' + 'x'.repeat(80),
      jsonSchema: {
        type: 'object',
        description: 'x'.repeat(70_000),
        properties: {},
      },
    })

    const accessor = Object.defineProperties({}, {
      name: { enumerable: true, value: 'accessor' },
      jsonSchema: { enumerable: true, get: routeSchema },
    })
    expect(() => snapshotHarnessFinalOutputContract(
      accessor as HarnessFinalOutputContract,
    )).toThrow(/enumerable data property/u)
  })

  it('fails capability admission before model or durable session mutation', async () => {
    let modelCalls = 0
    const model: HarnessModel = {
      capabilities: Object.freeze({ toolCalls: false, reasoning: false }),
      async *stream() {
        modelCalls += 1
        yield { type: 'final_output', value: { route: 'left', distance: 2 } }
        yield { type: 'done' }
      },
    }
    const core = createHarnessCore({ model })

    await expect(collect(core.runTurn({
      sessionId: 'unsupported-final-output',
      message: [text('route me')],
      finalOutput: routeContract(),
    }))).rejects.toMatchObject({
      code: 'final_output_json_schema_unsupported',
    })
    expect(modelCalls).toBe(0)
    expect(await core.getSession('unsupported-final-output')).toBeNull()
  })

  it('publishes one validated canonical output atomically and persists it on the assistant', async () => {
    const mutableMetadata = { provider: { requestId: 'request-1' } }
    const mutableValue = { route: 'left', distance: 2 }
    const requests: HarnessModelRequest[] = []
    let modelDone = false
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: true,
        finalOutputJsonSchema: true,
      }),
      async *stream(request) {
        requests.push(request)
        yield { type: 'reasoning_delta', delta: 'checking' }
        yield { type: 'text_delta', delta: '{ "route": "left" }' }
        yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 3 } }
        yield { type: 'metadata', metadata: mutableMetadata }
        mutableMetadata.provider.requestId = 'mutated-after-yield'
        yield { type: 'final_output', value: mutableValue }
        mutableValue.route = 'mutated-after-yield'
        modelDone = true
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const contract = routeContract()
    const core = createHarnessCore({ model })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'valid-final-output',
      message: [text('route me')],
      finalOutput: contract,
    })) {
      if (event.type === 'text_delta'
          || event.type === 'reasoning_delta'
          || event.type === 'model_metadata'
          || event.type === 'final_output') {
        expect(modelDone).toBe(true)
      }
      events.push(event)
    }

    expect(eventTypes(events)).toEqual([
      'turn_started',
      'model_started',
      'usage',
      'reasoning_delta',
      'text_delta',
      'model_metadata',
      'final_output',
      'turn_completed',
    ])
    const finalEvent = events.find((event) => event.type === 'final_output')
    expect(finalEvent).toMatchObject({
      output: {
        contract: { name: 'route_result', jsonSchema: routeSchema() },
        value: { route: 'left', distance: 2 },
        canonicalJson: '{"distance":2,"route":"left"}',
      },
    })
    if (finalEvent?.type !== 'final_output') throw new Error('Missing final output event.')
    expect(Object.isFrozen(finalEvent)).toBe(true)
    expect(Object.isFrozen(finalEvent.output)).toBe(true)
    expect(Object.isFrozen(finalEvent.output.value)).toBe(true)

    const requestContract = requests[0]?.finalOutput
    expect(requestContract).toEqual({ name: 'route_result', jsonSchema: routeSchema() })
    expect(Object.isFrozen(requestContract)).toBe(true)
    expect(Object.isFrozen(requestContract?.jsonSchema.properties.route)).toBe(true)

    const session = await core.getSession('valid-final-output')
    const assistant = session?.messages[1]
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: '{ "route": "left" }' }],
      reasoning: 'checking',
      modelMetadata: [{ provider: { requestId: 'request-1' } }],
      finalOutput: {
        contract: { name: 'route_result', jsonSchema: routeSchema() },
        value: { route: 'left', distance: 2 },
        canonicalJson: '{"distance":2,"route":"left"}',
      },
    })
    expect(Object.isFrozen(assistant?.finalOutput?.value)).toBe(true)
    if (!session) throw new Error('Missing persisted session.')
    expect(projectModelMessages(session, DEFAULT_HARNESS_CONFIG).at(-1)?.content).toEqual([
      { type: 'text', text: '{"distance":2,"route":"left"}' },
    ])
  })

  it('retains billed usage from an invalid attempt without leaking its buffered output', async () => {
    const requests: HarnessModelRequest[] = []
    const contract = routeContract()
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: true,
        finalOutputJsonSchema: true,
      }),
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'text_delta', delta: 'FIRST_SECRET_TEXT' }
          yield { type: 'reasoning_delta', delta: 'FIRST_SECRET_REASONING' }
          yield { type: 'usage', usage: { totalTokens: 999 } }
          yield { type: 'metadata', metadata: { secret: 'FIRST_SECRET_METADATA' } }
          yield {
            type: 'final_output',
            value: { route: 'left', distance: 'wrong type' },
          } as HarnessModelEvent
          return
        }
        yield { type: 'text_delta', delta: 'valid text' }
        yield { type: 'metadata', metadata: { attempt: 2 } }
        yield { type: 'final_output', value: { route: 'right', distance: 7 } }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const core = createHarnessCore({
      model,
      config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } },
      runtimeServices: { sleep: async () => undefined },
    })

    const events = await collect(core.runTurn({
      sessionId: 'invalid-output-retry',
      message: [text('route me')],
      finalOutput: contract,
    }))

    expect(eventTypes(events)).toEqual([
      'turn_started',
      'model_started',
      'usage',
      'retry_scheduled',
      'model_started',
      'text_delta',
      'model_metadata',
      'final_output',
      'turn_completed',
    ])
    expect(events.find((event) => event.type === 'retry_scheduled')).toMatchObject({
      code: 'invalid_final_output',
    })
    expect(JSON.stringify(events)).not.toContain('FIRST_SECRET')
    expect(requests).toHaveLength(2)
    expect(events.find(event => event.type === 'usage')).toMatchObject({ requestId: requests[0]!.requestId, usage: { totalTokens: 999 } })
    expect(requests[0]?.finalOutput).toBe(requests[1]?.finalOutput)

    const session = await core.getSession('invalid-output-retry')
    expect(JSON.stringify(session)).not.toContain('FIRST_SECRET')
    expect(session?.messages[1]).toMatchObject({
      content: [{ type: 'text', text: 'valid text' }],
      modelMetadata: [{ attempt: 2 }],
      finalOutput: {
        value: { route: 'right', distance: 7 },
      },
    })
  })

  it('fails a final invalid attempt without leaking its buffered observations', async () => {
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: true,
        finalOutputJsonSchema: true,
      }),
      async *stream() {
        yield { type: 'text_delta', delta: 'FAILED_SECRET_TEXT' }
        yield { type: 'reasoning_delta', delta: 'FAILED_SECRET_REASONING' }
        yield { type: 'usage', usage: { totalTokens: 999 } }
        yield { type: 'metadata', metadata: { secret: 'FAILED_SECRET_METADATA' } }
        yield {
          type: 'final_output',
          value: { FAILED_SECRET_PROPERTY: 1 },
        } as HarnessModelEvent
      },
    }
    const core = createHarnessCore({
      model,
      config: { retry: { maxAttempts: 1 } },
    })

    const events = await collect(core.runTurn({
      sessionId: 'invalid-output-final-attempt',
      assistantMessageId: 'invalid-output-assistant',
      message: [text('route me')],
      finalOutput: routeContract(),
    }))

    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'usage', 'turn_failed'])
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'invalid_final_output' })
    expect(JSON.stringify(events)).not.toContain('FAILED_SECRET')
    expect((await core.getSession('invalid-output-final-attempt'))?.messages[1]).toEqual({
      id: 'invalid-output-assistant',
      role: 'assistant',
      content: [],
      createdAt: expect.any(Number),
      metadata: { incomplete: true },
    })
  })

  it('drops a cancelled structured attempt before any buffered projection or transcript write', async () => {
    let enteredPendingRead: (() => void) | undefined
    const pendingRead = new Promise<void>((resolve) => {
      enteredPendingRead = resolve
    })
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: true,
        finalOutputJsonSchema: true,
      }),
      async *stream(request) {
        yield { type: 'text_delta', delta: 'CANCELLED_SECRET_TEXT' }
        yield { type: 'reasoning_delta', delta: 'CANCELLED_SECRET_REASONING' }
        yield { type: 'metadata', metadata: { secret: 'CANCELLED_SECRET_METADATA' } }
        enteredPendingRead?.()
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const core = createHarnessCore({ model })
    const collecting = collect(core.runTurn({
      sessionId: 'cancelled-final-output',
      message: [text('route me')],
      finalOutput: routeContract(),
    }))

    await pendingRead
    expect(core.cancelTurn('cancelled-final-output')).toBe(true)
    const events = await collecting

    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'turn_cancelled'])
    expect(JSON.stringify(events)).not.toContain('CANCELLED_SECRET')
    expect(JSON.stringify(await core.getSession('cancelled-final-output')))
      .not.toContain('CANCELLED_SECRET')
  })

  it('cancels buffered replay without persisting projections that were not delivered', async () => {
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: true,
        finalOutputJsonSchema: true,
      }),
      async *stream() {
        yield { type: 'text_delta', delta: 'published text' }
        yield { type: 'reasoning_delta', delta: 'UNPUBLISHED_REASONING' }
        yield { type: 'metadata', metadata: { secret: 'UNPUBLISHED_METADATA' } }
        yield { type: 'final_output', value: { route: 'left', distance: 2 } }
        yield { type: 'done' }
      },
    }
    const core = createHarnessCore({ model })
    const events: HarnessEvent[] = []

    for await (const event of core.runTurn({
      sessionId: 'cancelled-buffer-replay',
      assistantMessageId: 'cancelled-buffer-assistant',
      message: [text('route me')],
      finalOutput: routeContract(),
    })) {
      events.push(event)
      if (event.type === 'text_delta') {
        expect(core.cancelTurn('cancelled-buffer-replay')).toBe(true)
      }
    }

    expect(eventTypes(events)).toEqual([
      'turn_started',
      'model_started',
      'text_delta',
      'turn_cancelled',
    ])
    const session = await core.getSession('cancelled-buffer-replay')
    expect(session?.turns[0]?.status).toBe('cancelled')
    expect(session?.messages[1]).toMatchObject({
      id: 'cancelled-buffer-assistant',
      content: [{ type: 'text', text: 'published text' }],
      metadata: { incomplete: true },
    })
    expect(JSON.stringify(session)).not.toContain('UNPUBLISHED')
    expect(session?.messages[1]?.finalOutput).toBeUndefined()
  })

  it.each([1, 65_536])('accepts the same valid JSON in %i-character chunks and publishes atomically', async (chunkSize) => {
    const value = { route: 'x'.repeat(20_000), distance: 2 }
    const json = JSON.stringify(value)
    let modelDone = false
    const core = createHarnessCore({ model: {
      capabilities: { toolCalls: false, reasoning: true, finalOutputJsonSchema: true },
      async *stream() {
        yield { type: 'reasoning_delta', delta: 'before' }
        for (let offset = 0; offset < json.length; offset += chunkSize) {
          yield { type: 'text_delta', delta: json.slice(offset, offset + chunkSize) }
        }
        yield { type: 'metadata', metadata: { observed: true } }
        yield { type: 'reasoning_delta', delta: 'after' }
        yield { type: 'final_output', value }
        modelDone = true
        yield { type: 'done' }
      },
    } })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'fragmented-json', message: [text('Answer.')], finalOutput: routeContract() })) {
      if (['text_delta', 'reasoning_delta', 'model_metadata', 'final_output'].includes(event.type)) expect(modelDone).toBe(true)
      events.push(event)
    }
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'text_delta')).toEqual([expect.objectContaining({ delta: json })])
    expect(eventTypes(events).filter(type => ['reasoning_delta', 'text_delta', 'model_metadata', 'final_output'].includes(type)))
      .toEqual(['reasoning_delta', 'text_delta', 'model_metadata', 'reasoning_delta', 'final_output'])
    expect((await core.getSession('fragmented-json'))?.messages.at(-1)?.finalOutput?.value).toEqual(value)
  })

  it('accepts deep, wide and large JSON while keeping schema and cycle validation', () => {
    let schema: HarnessFinalOutputContract['jsonSchema'] = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }
    let value: Record<string, unknown> = { value: 'end' }
    for (let depth = 0; depth < 5_000; depth += 1) {
      schema = { type: 'object', properties: { child: schema }, required: ['child'] }
      value = { child: value }
    }
    const deep = snapshotHarnessFinalOutput({ name: 'deep', jsonSchema: schema }, value)
    let cursor = JSON.parse(deep.canonicalJson) as Record<string, unknown>
    for (let depth = 0; depth < 5_000; depth += 1) cursor = cursor.child as Record<string, unknown>
    expect(cursor.value).toBe('end')
    expect(Object.isFrozen(deep.value)).toBe(true)
    const properties = Object.fromEntries(Array.from({ length: 3_000 }, (_, index) => ['field' + index, { type: 'string' as const }]))
    const wide = { name: 'wide', jsonSchema: { type: 'object' as const, properties, additionalProperties: false as const } }
    expect(Object.keys(snapshotHarnessFinalOutput(wide, Object.fromEntries(Object.keys(properties).map(key => [key, 'ok']))).value)).toHaveLength(3_000)
    const large = snapshotHarnessFinalOutput(routeContract(), { route: 'x'.repeat(1_000_001), distance: 2 })
    expect(large.value.route).toHaveLength(1_000_001)
    const arrayContract: HarnessFinalOutputContract = { name: 'large_array', jsonSchema: { type: 'object', properties: { values: { type: 'array', items: { type: 'string' } } } } }
    expect(snapshotHarnessFinalOutput(arrayContract, { values: Array(70_000).fill('ok') }).value.values).toHaveLength(70_000)
    const cyclic: Record<string, unknown> = {}; cyclic.child = cyclic
    expect(() => snapshotHarnessFinalOutput({ name: 'cycle', jsonSchema: schema }, cyclic)).toThrow(/acyclic/u)
    expect(() => snapshotHarnessFinalOutput(routeContract(), { route: 1, distance: 2 })).toThrow(/does not match/u)
  })

  it('bounds assistant text before buffering either ordinary or structured output', async () => {
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream() {
        yield { type: 'text_delta', delta: 'OVERSIZED_SECRET' }
        yield { type: 'final_output', value: { route: 'left', distance: 2 } }
        yield { type: 'done' }
      },
    }
    const core = createHarnessCore({
      model,
      config: {
        retry: { maxAttempts: 1 },
        transcript: { maxAssistantTextCharacters: 4 },
      },
    })

    const events = await collect(core.runTurn({
      sessionId: 'bounded-final-output-text',
      message: [text('route me')],
      finalOutput: routeContract(),
    }))

    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'turn_failed'])
    expect(events.at(-1)).toMatchObject({
      type: 'turn_failed',
      code: 'assistant_text_limit_exceeded',
    })
    expect(JSON.stringify(events)).not.toContain('OVERSIZED_SECRET')
    expect(JSON.stringify(await core.getSession('bounded-final-output-text')))
      .not.toContain('OVERSIZED_SECRET')
  })

  it.each([
    {
      name: 'missing output',
      code: 'final_output_missing',
      events: [{ type: 'done' }] satisfies HarnessModelEvent[],
    },
    {
      name: 'duplicate outputs',
      code: 'duplicate_final_output',
      events: [
        { type: 'final_output', value: { route: 'left', distance: 2 } },
        { type: 'final_output', value: { route: 'right', distance: 3 } },
        { type: 'done' },
      ] satisfies HarnessModelEvent[],
    },
    {
      name: 'tool-call mixing',
      code: 'final_output_tool_call_conflict',
      events: [
        {
          type: 'tool_call',
          call: { id: 'call-1', name: 'lookup', arguments: {}, argumentsJson: '{}' },
        },
        { type: 'final_output', value: { route: 'left', distance: 2 } },
        { type: 'done' },
      ] satisfies HarnessModelEvent[],
    },
  ])('fails closed on $name without publishing either projection', async ({ code, events }) => {
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: true,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream() {
        for (const event of events) yield event
      },
    }
    const core = createHarnessCore({
      model,
      config: { retry: { maxAttempts: 1 } },
    })
    const observed = await collect(core.runTurn({
      sessionId: `invalid-protocol-${code}`,
      message: [text('route me')],
      finalOutput: routeContract(),
    }))

    expect(observed.at(-1)).toMatchObject({ type: 'turn_failed', code })
    expect(observed.some((event) => event.type === 'tool_call')).toBe(false)
    expect(observed.some((event) => event.type === 'final_output')).toBe(false)
  })

  it('rejects a forged transcript canonical JSON projection', () => {
    expect(() => decodeHarnessMessage({
      id: 'assistant-1',
      role: 'assistant',
      content: [],
      createdAt: 1,
      finalOutput: {
        contract: routeContract(),
        value: { route: 'left', distance: 2 },
        canonicalJson: '{"route":"different"}',
      },
    })).toThrow(/canonicalJson does not match/u)
  })

  it('revalidates durable values against their retained contract', () => {
    expect(() => decodeHarnessMessage({
      id: 'assistant-1',
      role: 'assistant',
      content: [],
      createdAt: 1,
      finalOutput: {
        contract: routeContract(),
        value: { route: true, distance: 2 },
        canonicalJson: '{"distance":2,"route":true}',
      },
    })).toThrow(/does not match/u)
  })

  it('keeps the live value identical to its canonical JSON number semantics', () => {
    const output = snapshotHarnessFinalOutput(routeContract(), {
      route: 'left',
      distance: -0,
    })

    expect(output.canonicalJson).toBe('{"distance":0,"route":"left"}')
    expect(Object.is(output.value.distance, 0)).toBe(true)
    expect(Object.is(output.value.distance, -0)).toBe(false)
  })

  it('continues structured-output sampling across provider_continuation steps before publishing final_output', async () => {
    let calls = 0
    const model: HarnessModel = {
      capabilities: Object.freeze({
        toolCalls: false,
        reasoning: false,
        finalOutputJsonSchema: true,
      }),
      async *stream() {
        calls += 1
        if (calls === 1) {
          yield { type: 'text_delta', delta: 'intermediate draft' }
          yield {
            type: 'provider_continuation',
            continuation: {
              schemaVersion: 1,
              provider: 'test',
              protocol: 'test',
              data: { endTurn: false },
            },
          }
          yield { type: 'done', finishReason: 'end_turn_false', nextAction: 'provider_continuation' }
          return
        }
        yield { type: 'final_output', value: { route: 'right', distance: 5 } }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const core = createHarnessCore({ model })
    const events = await collect(core.runTurn({
      sessionId: 'structured-provider-continuation',
      message: [text('route me')],
      finalOutput: routeContract(),
    }))

    expect(calls).toBe(2)
    expect(events.filter((event) => event.type === 'final_output')).toEqual([
      expect.objectContaining({ output: expect.objectContaining({ value: { route: 'right', distance: 5 } }) }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
  })
})
