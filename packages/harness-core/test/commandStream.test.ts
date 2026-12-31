// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessEvent, type HarnessModel, type HarnessTool, type HarnessToolResult } from '../src/index.js'
import { collectEvents, text } from './support/harnessTestHelpers.js'

function fixture(mode: 'normal' | 'truncated' | 'second' | 'strict' | 'unavailable' | 'legacy') {
  const execute = vi.fn((): HarnessToolResult => ({ status: 'completed', content: [text('sent')] }))
  const cancel = vi.fn()
  const tool: HarnessTool = {
    name: 'actions', concurrency: 'serial', execute,
    inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
    isAvailable: () => mode !== 'unavailable',
    openCommandStream(ctx) {
      if (mode === 'legacy') return
      let run: Promise<Readonly<HarnessToolResult>> | undefined
      return {
        append(delta) { if (delta === '{"n":') run = ctx.execute({ n: 1 }) },
        async finish() { return await run! },
        async cancel() { cancel(); await run },
      }
    },
  }
  let samples = 0
  const model: HarnessModel = {
    async *stream(request) {
      expect(request.tools?.some(t => 'openCommandStream' in t)).toBeFalsy()
      if (samples++) { yield { type: 'text_delta', delta: 'finished' }; yield { type: 'done' }; return }
      yield { type: 'tool_call_delta', name: 'actions', callId: 'c', argumentsDelta: '{"n":' }
      await new Promise(resolve => setTimeout(resolve, 0))
      if (mode === 'normal') expect(execute).toHaveBeenCalledOnce()
      if (mode === 'truncated') { yield { type: 'done', finishReason: 'length', discardUnfinishedToolDrafts: true }; return }
      yield { type: 'tool_call_delta', name: 'actions', callId: 'c', argumentsDelta: '1}' }
      for (const id of mode === 'second' ? ['c', 'other'] : ['c']) {
        yield { type: 'tool_call', call: { id, name: 'actions', arguments: { n: 1 }, argumentsJson: '{"n":1}' } }
      }
      yield { type: 'done', finishReason: 'tool_calls' }
    },
  }
  const core = createHarnessCore({ model, tools: [tool],
    ...(mode === 'strict' && { config: { toolLoop: { maxToolExecutions: 1 } } }) })
  const events: HarnessEvent[] = []
  return { execute, cancel, events, run: () => collectEvents(core.runTurn({ sessionId: 'session', message: [text('run')] }), events) }
}

describe('explicit command framing', () => {
  it('executes while sampling and returns a single parent settlement without replay', async () => {
    const f = fixture('normal')
    await f.run()
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.events.filter(e => e.type === 'tool_result')).toHaveLength(1)
    expect(f.events.at(-1)?.type).toBe('turn_completed')
  })
  it.each(['truncated', 'second'] as const)('stops on %s after commitment instead of retrying', async mode => {
    const f = fixture(mode)
    await f.run()
    expect(f.cancel).toHaveBeenCalledOnce()
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.events.some(e => e.type === 'retry_scheduled')).toBe(false)
    expect(f.events.at(-1)?.type).toBe('turn_failed')
  })
  it.each(['strict', 'unavailable', 'legacy'] as const)('leaves %s execution on the normal path', async mode => {
    const f = fixture(mode)
    await f.run()
    expect(f.execute).toHaveBeenCalledTimes(mode === 'unavailable' ? 0 : 1)
    if (mode !== 'unavailable') expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ callId: 'c' }))
  })
})
