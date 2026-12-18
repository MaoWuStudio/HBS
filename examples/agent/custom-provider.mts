// SPDX-License-Identifier: MPL-2.0
import type { HarnessModel } from '@hongbaoshu/harness-core'

// Minimal native adapter for a client that does not speak a built-in HTTP protocol.
export const model: HarnessModel = {
  async *stream(request) {
    request.signal.throwIfAborted()
    if (!request.messages.some(message => message.role === 'tool')) {
      yield { type: 'tool_call', call: {
        id: 'save-1', name: 'save', arguments: {}, argumentsJson: '{}',
      } }
      yield { type: 'done', finishReason: 'tool_calls', nextAction: 'host_tools' }
      return
    }
    yield { type: 'text_delta', delta: '请先核对上次的操作记录。' }
    yield { type: 'done', finishReason: 'stop' }
  },
}
