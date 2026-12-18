// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { createModel } from '@hongbaoshu/ai'
import { createHarnessCore } from '@hongbaoshu/harness-core'

const model = createModel({
  protocol: 'responses',
  model: 'local-example',
  stream: false,
  send({ body }) {
    const result = Array.isArray(body.input)
      ? body.input.find(item => item.type === 'function_call_output')
      : undefined
    if (!result && executions === 0) return { status: 'completed', output: [
      { type: 'function_call', call_id: 'lookup-1', name: 'lookup', arguments: '{"id":"A1"}' },
    ] }
    assert.ok(result)
    assert.equal(result.call_id, 'lookup-1')
    return { status: 'completed', output: [
      { type: 'message', content: [{ type: 'output_text', text: result.output }] },
    ] }
  },
})

let executions = 0
const core = createHarnessCore({
  model,
  tools: [{
    name: 'lookup',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    execute(context) {
      executions++
      assert.equal(executions, 1)
      assert.equal(context.arguments.id, 'A1')
      return { status: 'completed', content: [{ type: 'text', text: '已签收' }] }
    },
  }],
})

let terminal
for await (const event of core.runTurn({
  sessionId: 'orders', message: [{ type: 'text', text: '查询 A1' }],
})) terminal = event.type
assert.equal(terminal, 'turn_completed')
assert.equal(executions, 1)
const answer = (await core.getSession('orders'))?.messages.at(-1)?.content
assert.deepEqual(answer, [{ type: 'text', text: '已签收' }])
console.log(answer)
