// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { createModel } from '@hongbaoshu/ai'

// A custom transport can adapt an existing client to an async stream of JSON events.
const model = createModel({
  protocol: 'responses',
  model: 'local-example',
  async *send({ signal }) {
    for (const delta of ['第一段', '第二段']) {
      signal?.throwIfAborted()
      yield { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta }
    }
    yield { type: 'response.completed', response: {
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '第一段第二段' }] }],
    } }
  },
})

const controller = new AbortController()
try {
  for await (const event of model.stream({
    messages: [{ role: 'user', content: '分两段回答' }],
    signal: controller.signal,
  })) {
    if (event.type !== 'text_delta') continue
    console.log(event.delta)
    controller.abort()
  }
  assert.fail('Expected cancellation')
} catch (error) {
  if (error !== controller.signal.reason) throw error
  console.log('已取消')
}
