// SPDX-License-Identifier: MPL-2.0
import { createModel } from '@hongbaoshu/ai'

// Replace send with url and headers to use a Responses endpoint.
const model = createModel({
  protocol: 'responses',
  model: 'local-example',
  stream: false,
  send: () => ({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: '收到' }] }],
  }),
})

const answer = await model.complete('请确认收到')
console.log(answer.text, answer.finishReason)
