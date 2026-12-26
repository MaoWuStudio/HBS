// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  decodeHarnessSessionSnapshot,
  HarnessTurnInterruptedError,
  isJsonObject,
  runWithTimeout,
  type HarnessEvent,
  type HarnessModelRequest,
  type HarnessSchemaValidationResult,
  type HarnessTool,
  type HarnessToolCall,
  type HarnessToolResult,
  type JsonObject,
} from '../src/index.js'
import { createHarnessToolLoop, HarnessToolLoopProtocolError } from '../src/toolLoop.js'
import {
  collectEvents,
  createApproxHarnessCore,
  deterministicRuntimeServices,
  eventTypes,
  scriptedModel,
  text,
} from './support/harnessTestHelpers.js'

const objectSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { value: { type: 'integer' } },
  required: ['value'],
} as const

function call(id: string, name: string, argumentsValue: JsonObject = { value: 1 }): HarnessToolCall {
  return { id, name, arguments: argumentsValue, argumentsJson: JSON.stringify(argumentsValue) }
}

function completed(value: string): HarnessToolResult {
  return { status: 'completed', content: [text(value)] }
}

function makeTool(
  name: string,
  execute: HarnessTool['execute'],
  concurrency: HarnessTool['concurrency'] = 'serial',
): HarnessTool {
  return { name, inputSchema: objectSchema, concurrency, execute }
}

function resultCode(result: Readonly<HarnessToolResult>): unknown {
  return result.metadata?.code
}

function deepArguments(): JsonObject {
  let value: JsonObject = { leaf: 'retained' }
  for (let index = 0; index < 4_000; index += 1) value = { child: value }
  return value
}

const externalJsonTool = (execute: HarnessTool['execute']): HarnessTool => ({
  name: 'accept_json',
  schemaValidation: 'host',
  inputSchema: { type: 'object', additionalProperties: true },
  validate: (value) => ({ valid: isJsonObject(value), issues: [], truncated: false }),
  execute,
})

describe('provider-neutral Harness tool loop', () => {
  it.each([false, true])('releases only a completed read snapshot while keeping its receipt pending (nested=%s)', async nested => {
    const order: string[] = []
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const reader = makeTool('reader', async context => {
      order.push('snapshot')
      await Promise.resolve()
      context.releaseReadLock!()
      context.releaseReadLock!()
      await pending
      order.push('read result')
      return completed('copy')
    }, 'parallel_safe')
    const writer = makeTool('writer', context => {
      expect(context.releaseReadLock).toBeUndefined()
      order.push('write')
      finish()
      return completed('changed')
    })
    const batch = { ...makeTool('batch', async context => {
      const [result] = await Promise.all([context.invokeTool!(call('read', 'reader')), context.invokeTool!(call('write', 'writer'))])
      return result
    }), executionKind: 'orchestration' as const }
    const loop = createHarnessToolLoop({ sessionId: 's', turnId: 't', tools: [reader, writer, batch] })
    const result = await loop.acceptToolCalls(loop.beginModelTurn(), nested ? [call('b', 'batch')]
      : [{ ...call('read', 'reader'), async: true }, call('write', 'writer')])
    expect(result.settlements[0]?.result.status).toBe('completed')
    expect(order).toEqual(['snapshot', 'write', 'read result'])
  })

  it('allows a deferred Host tool to invoke admitted leaves under the original model call without recursion', async () => {
    const started = vi.fn()
    const settled = vi.fn()
    const run = vi.fn(() => completed('command receipt'))
    const command = makeTool('command', run)
    const managed: HarnessTool = {
      ...makeTool('managed', async (context) => {
        const target = context.arguments.value === 2 ? 'managed' : 'command'
        return context.invokeTool!(call('inner', target))
      }),
      executionKind: 'orchestration',
      modelVisibility: 'programmatic',
    }
    const catalog: HarnessTool = {
      ...makeTool('catalog', (context) => context.invokeTool!(call('entry', 'managed', context.arguments))),
      executionKind: 'orchestration',
    }
    const loop = createHarnessToolLoop({
      sessionId: 's',
      turnId: 't',
      tools: [catalog, managed, command],
      nestedObserver: { started, settled },
    })

    const result = await loop.acceptToolCalls(loop.beginModelTurn(), [call('model-call', 'catalog')])
    expect(result.settlements[0]?.result).toMatchObject(completed('command receipt'))
    expect(started.mock.calls.map(([invoked, parent]) => [invoked.name, parent])).toEqual([
      ['managed', 'model-call'],
      ['command', 'model-call'],
    ])
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ parentCallId: 'model-call' }))

    const recursive = await loop.acceptToolCalls(loop.beginModelTurn(), [call('recursive', 'catalog', { value: 2 })])
    expect(resultCode(recursive.settlements[0]!.result)).toBe('nested_orchestration_not_available')

    const denied = await loop.acceptToolCalls(loop.beginModelTurn(['catalog', 'managed']), [call('denied', 'catalog')])
    expect(denied.settlements[0]!.result.status).toBe('failed')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent calls to a serial catalog-only orchestration tool while allowing its leaves to run', async () => {
    const order: string[] = []
    const managed: HarnessTool = {
      ...makeTool('managed', async (context) => {
        order.push(`start-${context.callId}`)
        const result = await context.invokeTool!(call(`leaf-${context.callId}`, 'leaf'))
        order.push(`end-${context.callId}`)
        return result
      }),
      executionKind: 'orchestration',
      modelVisibility: 'programmatic',
    }
    const entry: HarnessTool = {
      ...makeTool('entry', async (context) => {
        const [first] = await Promise.all(['a', 'b'].map((id) => context.invokeTool!(call(id, 'managed'))))
        return first!
      }),
      executionKind: 'orchestration',
    }
    const loop = createHarnessToolLoop({
      sessionId: 's',
      turnId: 't',
      tools: [entry, managed, makeTool('leaf', () => completed('ok'))],
    })
    const result = await loop.acceptToolCalls(loop.beginModelTurn(), [call('model', 'entry')])
    expect(result.settlements[0]?.result.status).toBe('completed')
    expect(order).toEqual(['start-a', 'end-a', 'start-b', 'end-b'])
  })

  it('allows fresh observations of evolving state with identical arguments by default', async () => {
    let revision = 0
    const observe = vi.fn(() => completed(`page revision ${++revision}`))
    const loop = createHarnessToolLoop({ sessionId: 's', turnId: 't', tools: [makeTool('observe', observe)] })
    for (let i = 0; i < 5; i += 1) {
      const result = await loop.acceptToolCalls(loop.beginModelTurn(), [call(`observe-${i}`, 'observe')])
      expect(result.settlements[0]?.executed).toBe(true)
      expect(result.settlements[0]?.result.content).toEqual([text(`page revision ${i + 1}`)])
    }
    expect(observe).toHaveBeenCalledTimes(5)
  })

  it('returns every argument issue in one model-visible result without executing the tool', async () => {
    const execute = vi.fn(() => completed('ok'))
    const loop = createHarnessToolLoop({ sessionId: 's', turnId: 't', tools: [makeTool('read', execute)] })
    const outcome = await loop.acceptToolCalls(loop.beginModelTurn(), [call('bad', 'read', { other: 'private value' })])
    const result = outcome.settlements[0]!.result
    expect(result.content).toEqual([text([
      'Arguments for tool "read" are invalid.',
      '/value: required property is missing',
      '/other: undeclared properties are not allowed',
    ].join('\n'))])
    expect(result.metadata).toMatchObject({
      code: 'invalid_tool_arguments', truncated: false,
      issues: [{ path: '/value', code: 'required' }, { path: '/other', code: 'additional_property' }],
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps the root issue and discloses when the validator stopped early', async () => {
    const tool: HarnessTool = {
      ...externalJsonTool(() => completed('unexpected')),
      validate: () => ({ valid: false, issues: [{ path: '', code: 'external_schema', message: 'Wrong shape' }], truncated: true }),
    }
    const loop = createHarnessToolLoop({ sessionId: 's', turnId: 't', tools: [tool] })
    const outcome = await loop.acceptToolCalls(loop.beginModelTurn(), [call('bad', tool.name)])
    expect(outcome.settlements[0]?.result.content).toEqual([
      text('Arguments for tool "accept_json" are invalid at $: Wrong shape.\nValidation stopped at its configured bound.'),
    ])
  })

  it('delegates external JSON Schema validation without weakening ordinary tools', async () => {
    const execute = vi.fn(() => completed('validated'))
    const external: HarnessTool = {
      name: 'external',
      schemaValidation: 'host',
      inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: {}, additionalProperties: true },
      validate: (args) => ({
        valid: args.key === 'ok',
        issues: args.key === 'ok' ? [] : [{ path: '/key', code: 'external_schema', message: 'Expected ok' }],
        truncated: false,
      }),
      execute,
    }
    const loop = createHarnessToolLoop({ sessionId: 'session-1', turnId: 'turn-1', tools: [external] })
    const invalid = await loop.acceptToolCalls(loop.beginModelTurn(), [call('invalid', 'external', { key: 'no' })])
    expect(invalid.settlements[0]?.executed).toBe(false)
    expect(execute).not.toHaveBeenCalled()

    const valid = await loop.acceptToolCalls(loop.beginModelTurn(), [call('valid', 'external', { key: 'ok', free: { nested: true } })])
    expect(valid.settlements[0]?.executed).toBe(true)

    const missingValidator = { ...external }
    delete missingValidator.validate
    const native = { ...external }
    delete native.schemaValidation
    expect(() => createHarnessToolLoop({ sessionId: 's', turnId: 't', tools: [missingValidator] })).toThrow('Host validator')
    expect(() => createHarnessToolLoop({ sessionId: 's', turnId: 't', tools: [native] })).toThrow('not supported')
  })

  it('replays an identical lease without executing twice and executes the same payload under a new lease', async () => {
    const execute = vi.fn(({ callId }: { callId: string }) => completed(callId))
    const loop = createHarnessToolLoop({ sessionId: 'session-1', turnId: 'turn-1', tools: [makeTool('read', execute)] })
    const calls = [call('call-1', 'read')]
    const firstLease = loop.beginModelTurn()
    const onSettlement = vi.fn()

    const first = await loop.acceptToolCalls(firstLease, calls, onSettlement)
    const replay = await loop.acceptToolCalls(firstLease, [{ ...calls[0]! }], onSettlement)

    expect(replay).toBe(first)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(onSettlement).toHaveBeenCalledOnce()
    expect(first.settlements).toHaveLength(1)
    expect(first.settlements[0]).toMatchObject({ call: { id: 'call-1' }, result: { status: 'completed' }, executed: true })

    await expect(loop.acceptToolCalls(firstLease, [call('call-1', 'read', { value: 2 })]))
      .rejects.toMatchObject({ code: 'model_turn_payload_changed' })
    expect(execute).toHaveBeenCalledTimes(1)

    const second = await loop.acceptToolCalls(loop.beginModelTurn(), calls)
    expect(second.settlements).toHaveLength(1)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls.map(([context]) => context)).toEqual([
      expect.objectContaining({ sessionId: 'session-1', turnId: 'turn-1', modelTurn: 1, callId: 'call-1' }),
      expect.objectContaining({ sessionId: 'session-1', turnId: 'turn-1', modelTurn: 2, callId: 'call-1' }),
    ])
    expect(loop.snapshot()).toEqual({ modelTurns: 2, toolCalls: 2, toolExecutions: 2 })
  })

  it('honors an explicitly chosen identical-call limit across model turns', async () => {
    const execute = vi.fn(({ callId }: { callId: string }) => completed(callId))
    const loop = createHarnessToolLoop({
      sessionId: 'session-identical',
      turnId: 'turn-identical',
      tools: [makeTool('read', execute)],
      limits: { maxIdenticalCallsPerTurn: 2 },
    })

    const first = await loop.acceptToolCalls(loop.beginModelTurn(), [call('identical-1', 'read', { value: 1 })])
    const second = await loop.acceptToolCalls(loop.beginModelTurn(), [call('identical-2', 'read', { value: 1 })])
    const third = await loop.acceptToolCalls(loop.beginModelTurn(), [call('identical-3', 'read', { value: 1 })])

    expect(first.settlements[0]).toMatchObject({ executed: true })
    expect(second.settlements[0]).toMatchObject({ executed: true })
    expect(third.settlements[0]).toMatchObject({ executed: false, result: { status: 'failed' } })
    expect(resultCode(third.settlements[0]!.result)).toBe('identical_tool_call_limit_exceeded')
    expect(execute).toHaveBeenCalledTimes(2)
    expect(loop.snapshot()).toEqual({ modelTurns: 3, toolCalls: 3, toolExecutions: 2 })
  })

  it.each([
    { name: 'empty call ID', calls: [call('', 'read')], code: 'invalid_tool_call_id' },
    { name: 'duplicate call ID', calls: [call('same', 'read'), call('same', 'read')], code: 'duplicate_tool_call_id' },
  ])('rejects $name before any executor starts', async ({ calls, code }) => {
    const execute = vi.fn(() => completed('should not run'))
    const loop = createHarnessToolLoop({ sessionId: 'session-1', turnId: 'turn-1', tools: [makeTool('read', execute)] })

    await expect(loop.acceptToolCalls(loop.beginModelTurn(), calls)).rejects.toMatchObject({ code })
    expect(execute).not.toHaveBeenCalled()
    expect(loop.snapshot().toolExecutions).toBe(0)
  })

  it('pairs unknown, schema-invalid, throwing, structurally invalid, and aborting calls cleanly', async () => {
    const validExecute = vi.fn(() => completed('valid'))
    const throwingExecute = vi.fn(() => { throw new Error('boom') })
    const abortError = () => Object.assign(new Error('aborted by host'), { name: 'AbortError' })
    const loop = createHarnessToolLoop({
      sessionId: 'session-1',
      turnId: 'turn-1',
      tools: [
        makeTool('valid', validExecute),
        makeTool('throws', throwingExecute),
        makeTool('invalid-result', () => ({ status: 'completed', content: [{ type: 'bogus' }] }) as unknown as HarnessToolResult),
        makeTool('sync-abort', () => { throw abortError() }),
        makeTool('async-abort', async () => { throw abortError() }),
      ],
    })
    const calls = [
      call('unknown-1', 'missing'),
      call('schema-1', 'valid', { value: 'wrong' }),
      call('throw-1', 'throws'),
      call('invalid-res-1', 'invalid-result'),
      call('sync-abort-1', 'sync-abort'),
      call('async-abort-1', 'async-abort'),
    ]

    const outcome = await loop.acceptToolCalls(loop.beginModelTurn(), calls)

    expect(outcome.settlements.map((entry) => entry.call.id)).toEqual(calls.map((item) => item.id))
    expect(outcome.settlements.map((entry) => resultCode(entry.result))).toEqual([
      'unknown_tool',
      'invalid_tool_arguments',
      'tool_execution_outcome_unknown',
      'invalid_tool_result_outcome_unknown',
      'tool_execution_outcome_unknown',
      'tool_execution_outcome_unknown',
    ])
    expect(outcome.settlements.map((entry) => entry.result.status)).toEqual([
      'failed', 'failed', 'indeterminate', 'indeterminate', 'indeterminate', 'indeterminate',
    ])
    expect(outcome.settlements.map((entry) => entry.executed)).toEqual([false, false, true, true, true, true])
    expect(validExecute).not.toHaveBeenCalled()
    expect(throwingExecute).toHaveBeenCalledOnce()
  })

  it('pairs cancellation and does not start subsequent serial calls or barriers', async () => {
    const serialController = new AbortController()
    const serialStarted: string[] = []
    const serialExecute = vi.fn(({ callId }: { callId: string }) => {
      serialStarted.push(callId)
      return new Promise<HarnessToolResult>(() => {})
    })
    const serialLoop = createHarnessToolLoop({
      sessionId: 'session-1',
      turnId: 'turn-1',
      signal: serialController.signal,
      tools: [makeTool('serial', serialExecute)],
    })
    const serialRunning = serialLoop.acceptToolCalls(serialLoop.beginModelTurn(), [
      call('cancel-1', 'serial'),
      call('cancel-2', 'serial'),
    ])
    await vi.waitFor(() => expect(serialStarted).toEqual(['cancel-1']))
    serialController.abort('stop now')
    const serialOutcome = await serialRunning
    expect(serialOutcome.settlements.map((entry) => entry.result.status)).toEqual(['indeterminate', 'cancelled'])
    expect(serialOutcome.settlements.map((entry) => resultCode(entry.result))).toEqual([
      'tool_execution_outcome_unknown',
      'tool_execution_cancelled',
    ])
    expect(serialOutcome.settlements.map((entry) => entry.executed)).toEqual([true, false])
    expect(serialExecute).toHaveBeenCalledOnce()

    // Stopping a parallel group must not start a serial barrier or later groups.
    const mixedController = new AbortController()
    const mixedStarts: string[] = []
    const mixedExecute: HarnessTool['execute'] = ({ callId }) => {
      mixedStarts.push(callId)
      return new Promise(() => {})
    }
    const mixedLoop = createHarnessToolLoop({
      sessionId: 's',
      turnId: 'mixed-stop',
      signal: mixedController.signal,
      tools: [makeTool('read', mixedExecute, 'parallel_safe'), makeTool('write', mixedExecute)],
    })
    const mixedRunning = mixedLoop.acceptToolCalls(mixedLoop.beginModelTurn(), [
      call('a', 'read'), call('b', 'read'), call('c', 'write'), call('d', 'read'),
    ])
    await vi.waitFor(() => expect(mixedStarts).toEqual(['a', 'b']))
    mixedController.abort('user stop')
    const mixedOutcome = await mixedRunning
    expect(mixedStarts).toEqual(['a', 'b'])
    expect(mixedOutcome.settlements.map((item) => item.result.status)).toEqual([
      'indeterminate', 'indeterminate', 'cancelled', 'cancelled',
    ])
    expect(mixedOutcome.settlements.map((item) => item.executed)).toEqual([true, true, false, false])
  })

  it('schedules parallel-safe groups around serial barriers and settles promptly', async () => {
    let releaseParallel = () => {}
    const parallelGate = new Promise<void>((resolve) => { releaseParallel = resolve })
    const parallelStarted: string[] = []
    const parallelLoop = createHarnessToolLoop({
      sessionId: 'session-1',
      turnId: 'parallel-turn',
      tools: [makeTool('parallel', async ({ callId }) => {
        parallelStarted.push(callId)
        await parallelGate
        return completed(callId)
      }, 'parallel_safe')],
    })
    const parallelRunning = parallelLoop.acceptToolCalls(parallelLoop.beginModelTurn(), [
      call('parallel-1', 'parallel'),
      call('parallel-2', 'parallel'),
    ])
    await vi.waitFor(() => expect(parallelStarted).toEqual(['parallel-1', 'parallel-2']))
    releaseParallel()
    expect((await parallelRunning).executionMode).toBe('parallel')

    let releaseFirst = () => {}
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const serialStarted: string[] = []
    const serialLoop = createHarnessToolLoop({
      sessionId: 'session-1',
      turnId: 'serial-turn',
      tools: [
        makeTool('parallel', async ({ callId }) => {
          serialStarted.push(callId)
          await firstGate
          return completed(callId)
        }, 'parallel_safe'),
        makeTool('serial', ({ callId }) => {
          serialStarted.push(callId)
          return completed(callId)
        }),
      ],
    })
    const serialRunning = serialLoop.acceptToolCalls(serialLoop.beginModelTurn(), [
      call('serial-1', 'parallel'),
      call('serial-2', 'serial'),
    ])
    await vi.waitFor(() => expect(serialStarted).toEqual(['serial-1']))
    releaseFirst()
    expect((await serialRunning).executionMode).toBe('serial')
    expect(serialStarted).toEqual(['serial-1', 'serial-2'])

    // Contiguous parallel groups on both sides of a serial barrier settle promptly in arrival order.
    const starts: string[] = []
    const releases = new Map<string, (result: HarnessToolResult) => void>()
    const notifications: string[] = []
    const execute: HarnessTool['execute'] = ({ callId }) => {
      starts.push(callId)
      return new Promise((resolve) => { releases.set(callId, resolve) })
    }
    const mixedLoop = createHarnessToolLoop({
      sessionId: 's',
      turnId: 'mixed',
      tools: [makeTool('read', execute, 'parallel_safe'), makeTool('write', execute)],
    })
    const ids = ['a', 'b', 'write', 'd', 'e']
    const running = mixedLoop.acceptToolCalls(
      mixedLoop.beginModelTurn(),
      ids.map((id) => call(id, id === 'write' ? 'write' : 'read')),
      (settlement) => { notifications.push(settlement.call.id) },
    )
    await vi.waitFor(() => expect(starts).toEqual(['a', 'b']))
    releases.get('b')!(completed('b'))
    await vi.waitFor(() => expect(notifications).toEqual(['b']))
    expect(starts).toEqual(['a', 'b'])
    releases.get('a')!(completed('a'))
    await vi.waitFor(() => expect(starts).toEqual(['a', 'b', 'write']))
    releases.get('write')!({ status: 'indeterminate', content: [text('Outcome unknown; observe before retrying')] })
    await vi.waitFor(() => expect(starts).toEqual(ids))
    releases.get('e')!({ status: 'failed', content: [text('Lookup failed')] })
    releases.get('d')!(completed('d'))
    const outcome = await running
    expect(outcome.executionMode).toBe('mixed')
    expect(outcome.settlements.map((item) => item.call.id)).toEqual(ids)
    expect(outcome.settlements.map((item) => item.result.status)).toEqual([
      'completed', 'completed', 'indeterminate', 'completed', 'failed',
    ])
    expect(starts).toEqual(ids)
    expect(notifications).toEqual(['b', 'a', 'write', 'e', 'd'])
  })

  it('enforces model-turn, call, and execution limits without unpaired calls', async () => {
    const execute = vi.fn(({ callId }: { callId: string }) => completed(callId))
    const loop = createHarnessToolLoop({
      sessionId: 'session-1',
      turnId: 'turn-1',
      limits: { maxModelTurns: 1, maxToolCallsPerModelTurn: 3, maxToolExecutions: 1 },
      tools: [makeTool('read', execute)],
    })
    const outcome = await loop.acceptToolCalls(loop.beginModelTurn(), [call('limit-1', 'read'), call('limit-2', 'read')])

    expect(outcome.settlements).toHaveLength(2)
    expect(outcome.settlements[0]).toMatchObject({ executed: true, result: { status: 'completed' } })
    expect(outcome.settlements[1]).toMatchObject({ executed: false, result: { status: 'failed' } })
    expect(resultCode(outcome.settlements[1]!.result)).toBe('tool_execution_limit_exceeded')
    expect(execute).toHaveBeenCalledOnce()
    expect(() => loop.beginModelTurn()).toThrow(HarnessToolLoopProtocolError)
    expect(() => loop.beginModelTurn()).toThrow(expect.objectContaining({ code: 'model_turn_limit_exceeded' }))

    const callLimitedExecute = vi.fn(() => completed('should not run'))
    const callLimited = createHarnessToolLoop({
      sessionId: 'session-2',
      turnId: 'turn-2',
      limits: { maxToolCallsPerModelTurn: 1 },
      tools: [makeTool('read', callLimitedExecute)],
    })
    const callLimitOutcome = await callLimited.acceptToolCalls(
      callLimited.beginModelTurn(),
      [call('call-limit-1', 'read'), call('call-limit-2', 'read')],
    )
    expect(callLimitOutcome.settlements).toHaveLength(2)
    expect(callLimitOutcome.settlements.every((entry) => resultCode(entry.result) === 'tool_call_limit_exceeded')).toBe(true)
    expect(callLimitedExecute).not.toHaveBeenCalled()
  })
})

describe('tool capacity, payload fidelity, and model-led continuation', () => {
  const continuationInput = { sessionId: 'tool-continuation', message: [text('Continue the work.')] }
  const inspectCall = { id: 'inspect-1', name: 'inspect', arguments: {}, argumentsJson: '{}' }
  const inspectTool = (execute: HarnessTool['execute']): HarnessTool => ({
    name: 'inspect',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute,
  })

  it('delivers all five valid tool images by default and honors an explicit image count', async () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const images = Array.from({ length: 5 }, (_, index) => ({
      type: 'image' as const,
      name: `image-${index}.png`,
      source: { type: 'base64' as const, mediaType: 'image/png' as const, data },
    }))
    for (const maximum of [undefined, 2]) {
      let calls = 0
      const requests: HarnessModelRequest[] = []
      const core = createHarnessCore({
        ...(maximum === undefined ? {} : { config: { toolLoop: { maxToolResultImages: maximum } } }),
        tools: [{ name: 'pictures', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: images }) }],
        model: {
          capabilities: { toolCalls: true, reasoning: false },
          async *stream(request) {
            requests.push(request)
            if (calls++ === 0) {
              yield { type: 'tool_call', call: { id: 'pictures-1', name: 'pictures', arguments: {}, argumentsJson: '{}' } }
              yield { type: 'done', finishReason: 'tool_calls' }
            } else {
              yield { type: 'text_delta', delta: 'Seen.' }
              yield { type: 'done' }
            }
          },
        },
      })
      const events = await collectEvents(core.runTurn({
        sessionId: 'images',
        message: [text('Inspect.')],
        inputCapacityTokens: 200_000,
      }))
      expect(events.at(-1)?.type).toBe('turn_completed')
      const delivered = requests[1]?.messages.find((message) => message.role === 'tool')?.content
      expect(delivered?.filter((part) => part.type === 'image')).toEqual(images.slice(0, maximum))
      expect((await core.getSession('images'))?.messages.find((message) => message.role === 'tool')?.content).toEqual(images)
    }
  })

  it('completes text and reasoning beyond the former million-character defaults and delivers large-array results', async () => {
    const longText = '完整'.repeat(500_001)
    const longCore = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'reasoning_delta', delta: longText }
          yield { type: 'text_delta', delta: longText }
          yield { type: 'done' }
        },
      },
    })
    const longEvents = await collectEvents(longCore.runTurn({ sessionId: 'long-output', message: [text('Continue.')] }))
    expect(longEvents.at(-1)?.type).toBe('turn_completed')
    const assistant = (await longCore.getSession('long-output'))?.messages.at(-1)
    expect(assistant?.content).toEqual([text(longText)])
    expect(assistant?.reasoning).toBe(longText)

    const requests: HarnessModelRequest[] = []
    const resultText = `head\n${'完整工具结果🌏\n'.repeat(6_000)}\ntail`
    const values = Array.from({ length: 8_191 }, () => 'value')
    const execute = vi.fn<HarnessTool['execute']>(() => completed(resultText))
    const arrayCore = createHarnessCore({
      tools: [{
        name: 'inspect',
        inputSchema: { type: 'object', properties: { values: { type: 'array', items: { type: 'string' } } }, required: ['values'] },
        execute,
      }],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length < 3) {
            const args = requests.length === 1 ? { values: [false] } : { values }
            yield { type: 'tool_call', call: { id: `call-${requests.length}`, name: 'inspect', arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'Received the complete result.' }
            yield { type: 'done' }
          }
        },
      },
    })
    const events = await collectEvents(arrayCore.runTurn({
      sessionId: 'capacity',
      message: [text('Inspect.')],
      inputCapacityTokens: 950_000,
      automaticTokenCompaction: false,
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]?.[0].arguments).toEqual({ values })
    expect(requests).toHaveLength(3)
    expect(requests[1]!.messages.find((message) => message.role === 'tool')?.toolResult).toMatchObject({ status: 'failed', isError: true })
    const delivered = requests[2]!.messages.find((message) => message.toolResult?.callId === 'call-2')
    expect(delivered?.content).toEqual([text(resultText)])
    expect((await arrayCore.getSession('capacity'))?.messages.find((message) => message.toolResult?.callId === 'call-2')?.content)
      .toEqual(delivered?.content)
  })

  it('carries 4000-depth validated JSON through the tool loop and Core, and settles local planning failures', async () => {
    const value = deepArguments()
    const loopExec = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const loop = createHarnessToolLoop({ sessionId: 'deep', turnId: 'turn', tools: [externalJsonTool(loopExec)] })
    const deepCall = { id: 'deep', name: 'accept_json', arguments: value, argumentsJson: JSON.stringify(value) }
    const lease = loop.beginModelTurn()
    const first = await loop.acceptToolCalls(lease, [deepCall])
    expect(first.settlements[0]).toMatchObject({ executed: true, result: { status: 'completed' } })
    expect(await loop.acceptToolCalls(lease, [{ ...deepCall, arguments: JSON.parse(deepCall.argumentsJson) }])).toBe(first)
    await expect(loop.acceptToolCalls(lease, [{ ...deepCall, arguments: { changed: true } }]))
      .rejects.toMatchObject({ code: 'model_turn_payload_changed' })
    expect(loopExec).toHaveBeenCalledOnce()

    const coreExec = vi.fn(() => completed('accepted'))
    let coreRequests = 0
    let continuation = ''
    const core = createHarnessCore({
      tools: [externalJsonTool(coreExec)],
      model: {
        async *stream(request) {
          if (++coreRequests === 1) yield { type: 'tool_call', call: deepCall }
          else {
            continuation = JSON.stringify(request.messages)
            yield { type: 'text_delta', delta: 'Finished' }
          }
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 'deep-core', message: [text('Call the tool')] }))
    expect(coreExec).toHaveBeenCalledOnce()
    expect(coreRequests).toBeGreaterThanOrEqual(2)
    expect(continuation).toContain('accepted')
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect((await core.getSession('deep-core'))?.turns.at(-1)?.status).toBe('completed')

    // Local planning failure settles as unstarted failed result and lets the model continue.
    const planExec = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    let planRequests = 0
    let sawFailure = false
    const planCore = createHarnessCore({
      tools: [{ ...externalJsonTool(planExec), validate: () => undefined as unknown as HarnessSchemaValidationResult }],
      model: {
        async *stream(request) {
          if (++planRequests === 1) yield { type: 'tool_call', call: { id: 'not-started', name: 'accept_json', arguments: {}, argumentsJson: '{}' } }
          else {
            sawFailure ||= request.messages.some((message) => message.toolResult?.callId === 'not-started' && message.toolResult.status === 'failed')
            yield { type: 'text_delta', delta: 'Continuing independent work.' }
          }
          yield { type: 'done' }
        },
      },
    })
    const planEvents = await collectEvents(planCore.runTurn({ sessionId: 'planning-failure', message: [text('Call the tool')] }))
    expect(planExec).not.toHaveBeenCalled()
    expect(planEvents.find((event) => event.type === 'tool_result')).toMatchObject({
      result: { status: 'failed', metadata: { code: 'tool_batch_not_started' } },
    })
    expect(sawFailure).toBe(true)
    expect(planEvents.at(-1)?.type).toBe('turn_completed')
  })

  it.each([
    ['reported failure', () => ({ status: 'failed', content: [text('Observation unavailable.')] }), 'failed'],
    ['unknown effect', () => ({ status: 'indeterminate', content: [text('Effect unconfirmed.')] }), 'indeterminate'],
    ['synchronous exception', () => { throw new Error('Connection closed after dispatch') }, 'indeterminate'],
    ['asynchronous exception', async () => { throw new Error('Connection closed after dispatch') }, 'indeterminate'],
    ['malformed result', () => ({ status: 'invalid', content: [] } as unknown as HarnessToolResult), 'indeterminate'],
  ] as const)('passes %s to the next model request without automatic tool replay', async (_label, execute, status) => {
    const requests: HarnessModelRequest[] = []
    const run = vi.fn(execute as HarnessTool['execute'])
    const core = createHarnessCore({
      tools: [inspectTool(run)],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: inspectCall }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'I have the result and will choose the next step without repeating that operation.' }
            yield { type: 'done' }
          }
        },
      },
    })
    const events = await collectEvents(core.runTurn(continuationInput))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toHaveLength(2)
    expect(requests[1]?.messages.at(-1)).toMatchObject({ role: 'tool', toolResult: { status, isError: true } })
    expect(run).toHaveBeenCalledOnce()
  })

  it('allows normal work beyond the retired turn, batch and execution defaults', async () => {
    let requests = 0
    const execute = vi.fn(() => completed('Observed'))
    const core = createHarnessCore({
      tools: [inspectTool(execute)],
      model: {
        async *stream() {
          const round = requests++
          if (round < 34) {
            const count = round === 0 ? 33 : 4
            for (let index = 0; index < count; index += 1) {
              yield { type: 'tool_call', call: { ...inspectCall, id: `${round}-${index}` } }
            }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'All observations complete.' }
            yield { type: 'done' }
          }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ ...continuationInput, automaticTokenCompaction: false }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toBe(35)
    expect(execute).toHaveBeenCalledTimes(165)
  })

  it.each(['{unfinished', '[1,2]', 'null', ''])('returns malformed arguments %j as one failed call while valid sibling work continues', async (raw) => {
    const invalidCall = { ...inspectCall, arguments: null, argumentsJson: raw }
    const validCall = { ...inspectCall, id: 'valid-call' }
    const requests: HarnessModelRequest[] = []
    const execute = vi.fn(() => completed('Observed'))
    const core = createHarnessCore({
      tools: [inspectTool(execute)],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: invalidCall }
            yield { type: 'tool_call', call: validCall }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'The malformed call was not executed; the other observation succeeded.' }
            yield { type: 'done' }
          }
        },
      },
    })
    const events = await collectEvents(core.runTurn(continuationInput))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(execute).toHaveBeenCalledOnce()
    expect(events.filter((event) => event.type === 'tool_result')).toMatchObject([
      { call: invalidCall, result: { status: 'failed', metadata: { code: 'invalid_tool_arguments_json' } } },
      { call: validCall, result: { status: 'completed' } },
    ])
    expect(requests[1]?.messages[1]?.toolCalls).toEqual([invalidCall, validCall])
    const stored = decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(await core.getSession(continuationInput.sessionId))))
    expect(stored.messages[1]?.toolCalls?.[0]).toEqual(invalidCall)
    expect(stored.messages[2]?.metadata?.executed).toBe(false)
  })

  it.each([
    {
      label: 'null marker contradicting valid JSON object',
      sessionId: 'null-contradicts-object',
      arguments: null,
      argumentsJson: '{}',
      code: 'tool_call_arguments_mismatch',
    },
    {
      label: 'parsed object paired with unparseable JSON',
      sessionId: 'malformed-tool-json',
      arguments: { query: 'station' },
      argumentsJson: 'not-json',
      code: 'invalid_tool_call_arguments_json',
    },
    {
      label: 'parsed object disagreeing with JSON payload',
      sessionId: 'mismatched-tool-json',
      arguments: { query: 'station' },
      argumentsJson: '{"query":"airport"}',
      code: 'tool_call_arguments_mismatch',
    },
  ] as const)('rejects $label before any execution', async ({ sessionId, arguments: args, argumentsJson, code }) => {
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const fake = scriptedModel([[
      { type: 'tool_call', call: { id: `call-${sessionId}`, name: 'inspect', arguments: args, argumentsJson } },
      { type: 'done', finishReason: 'tool_calls' },
    ]])
    const core = createHarnessCore({
      model: fake.model,
      tools: [inspectTool(execute)],
      runtimeServices: deterministicRuntimeServices(),
    })

    const events = await collectEvents(core.runTurn({ sessionId, message: [text('look it up')] }))
    const saved = await core.getSession(sessionId)

    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'turn_failed'])
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code })
    expect(execute).not.toHaveBeenCalled()
    expect(saved?.messages.some((message) => message.role === 'tool')).toBe(false)
    expect(saved?.turns.at(-1)?.status).toBe('failed')
  })

  it.each(['stream', 'tool'] as const)('preserves a Host interruption cause during %s work without emitting turn_cancelled', async (phase) => {
    const controller = new AbortController()
    const cause = new HarnessTurnInterruptedError('host_control_unavailable', 'The Host control service is unavailable.')
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    let observedReason: unknown
    const pending = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        observedReason = signal.reason
        reject(new Error('aborted'))
      }, { once: true })
      started()
    })
    const core = createHarnessCore({
      tools: [inspectTool((context) => pending(context.signal))],
      model: {
        async *stream(request) {
          if (phase === 'tool') {
            yield { type: 'tool_call', call: inspectCall }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'Working.' }
            await pending(request.signal)
          }
        },
      },
    })
    const collecting = collectEvents(core.runTurn({ ...continuationInput, signal: controller.signal }))
    await ready
    controller.abort(cause)
    const events = await collecting
    expect(observedReason).toBe(cause)
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: cause.code, message: cause.message })
    expect(events.some((event) => event.type === 'turn_cancelled')).toBe(false)
    expect((await core.getSession(continuationInput.sessionId))?.turns.at(-1)).toMatchObject({
      status: 'failed',
      error: { code: cause.code, message: cause.message },
    })
  })
})

describe('Host user decisions, model deadlines, and tool execution deadlines', () => {
  afterEach(() => vi.useRealTimers())

  it('allows continuously progressing model output beyond two minutes by default', async () => {
    vi.useFakeTimers()
    let requests = 0
    const core = createHarnessCore({
      model: {
        async *stream() {
          requests += 1
          for (let index = 0; index < 14; index += 1) {
            await new Promise((resolve) => setTimeout(resolve, 10_000))
            yield { type: 'text_delta', delta: `part-${index} ` }
          }
          yield { type: 'done' }
        },
      },
    })
    const collecting = collectEvents(core.runTurn({ sessionId: 'stream-deadline', message: [text('Continue.')] }))
    await vi.advanceTimersByTimeAsync(150_000)
    const events = await collecting
    expect(events.filter((event) => event.type === 'text_delta')).toHaveLength(14)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toBe(1)
  })

  it.each(['not_started', 'started'] as const)('reports a timed out target as %s and lets the model continue without replay', async (state) => {
    vi.useFakeTimers()
    let entered!: () => void
    const active = new Promise<void>((resolve) => { entered = resolve })
    let requests = 0
    let executions = 0
    const events: HarnessEvent[] = []
    const core = createApproxHarnessCore({
      config: { timeout: { toolMs: 100 } },
      tools: [{
        name: 'effect',
        inputSchema: { type: 'object', properties: {} },
        execute: (context) => {
          executions += 1
          context.reportTargetState?.(state)
          entered()
          return new Promise(() => {})
        },
      }],
      model: {
        async *stream() {
          if (++requests === 1) yield { type: 'tool_call', call: { id: 'effect-call', name: 'effect', arguments: {}, argumentsJson: '{}' } }
          else yield { type: 'text_delta', delta: 'Observed failure; continuing independent work.' }
          yield { type: 'done', nextAction: requests === 1 ? 'host_tools' : 'complete' }
        },
      },
    })
    const done = collectEvents(core.runTurn({ sessionId: 's', message: [text('Run once.')] }), events)
    await active
    await vi.advanceTimersByTimeAsync(101)
    await done
    expect(events.find((event) => event.type === 'tool_result')).toMatchObject({
      result: {
        status: state === 'not_started' ? 'failed' : 'indeterminate',
        metadata: { code: 'tool_execution_timeout', targetStarted: state === 'started' },
      },
    })
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toBe(2)
    expect(executions).toBe(1)
  })

  it('keeps a real tool pending beyond 120 seconds while waiting for the user without re-sampling', async () => {
    vi.useFakeTimers()
    let answer!: () => void
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    const events: HarnessEvent[] = []
    let requests = 0
    const core = createApproxHarnessCore({
      model: {
        async *stream() {
          if (++requests === 1) yield { type: 'tool_call', call: { id: 'question', name: 'ask_user', arguments: {}, argumentsJson: '{}' } }
          else yield { type: 'text_delta', delta: 'Answer received.' }
          yield { type: 'done', nextAction: requests === 1 ? 'host_tools' : 'complete' }
        },
      },
      tools: [{
        name: 'ask_user',
        inputSchema: { type: 'object', properties: {} },
        async execute(context) {
          await context.waitForUser!(() => new Promise<void>((resolve) => {
            answer = resolve
            entered()
          }))
          return completed('approved')
        },
      }],
    })
    const done = collectEvents(core.runTurn({ sessionId: 's', message: [text('Ask first.')] }), events)
    await waiting
    await vi.advanceTimersByTimeAsync(300_000)
    expect(requests).toBe(1)
    expect(events.some((event) => event.type === 'tool_result' || event.type === 'turn_failed')).toBe(false)
    answer()
    await done
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.find((event) => event.type === 'tool_result')).toMatchObject({ result: { status: 'completed' } })
  })

  it('retains remaining active-work budget across nested waits, cancels promptly, and resumes after rejection', async () => {
    vi.useFakeTimers()
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

    const nested = runWithTimeout('execution', 100, new AbortController().signal, async (_, wait) => {
      await sleep(30)
      await wait(() => wait(() => sleep(500)))
      await sleep(80)
    })
    const nestedCheck = expect(nested).rejects.toThrow('100ms')
    await vi.advanceTimersByTimeAsync(630)
    await nestedCheck
    expect(vi.getTimerCount()).toBe(0)

    const controller = new AbortController()
    const cancelled = runWithTimeout('approval', 100, controller.signal, (_, wait) => wait(() => new Promise(() => {})))
    const cancelCheck = expect(cancelled).rejects.toThrow('cancelled')
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    await cancelCheck
    expect(vi.getTimerCount()).toBe(0)

    const resumed = runWithTimeout('execution', 100, new AbortController().signal, async (_, wait) => {
      await wait(() => Promise.reject(new Error('dismissed'))).catch(() => {})
      await new Promise(() => {})
    })
    const resumeCheck = expect(resumed).rejects.toThrow('100ms')
    await vi.advanceTimersByTimeAsync(101)
    await resumeCheck
    expect(vi.getTimerCount()).toBe(0)
  })
})
