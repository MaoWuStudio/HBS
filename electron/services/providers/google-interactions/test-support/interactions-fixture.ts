// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelEvent, HarnessModelMessage, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { createTestHarnessModelRequest } from '../../test-support'

export interface CapturedBody {
  input: Array<{ type: string; content?: unknown[] }>
  tools?: unknown[]
  previous_interaction_id?: string
  continuation_token?: string
}
export const config = { provider: 'google', apiKey: 'test-key', model: 'gemini-4-carbon' }
export const user = (text: string): HarnessModelMessage => ({ role: 'user', content: [{ type: 'text', text }] })
export const request = (extra: Partial<HarnessModelRequest> = {}): HarnessModelRequest =>
  createTestHarnessModelRequest({
    sessionId: 's',
    turnId: 't',
    modelId: undefined,
    systemPrompt: 'Use tools.',
    context: [],
    messages: [user('hello')],
    tools: [{ name: 'lookup', description: 'Look up', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
    cacheHint: { key: 'prefix', stablePrefixMessageCount: 0 },
    ...extra,
  })
export const created = (id: string) => ({ event_type: 'interaction.created', interaction: { id } })
export const start = (index: number, step: object) => ({ event_type: 'step.start', index, step })
export const delta = (index: number, value: object) => ({ event_type: 'step.delta', index, delta: value })
export const stop = (index: number) => ({ event_type: 'step.stop', index })
export const completed = (id: string, status: string, extra: object = {}) => ({
  event_type: 'interaction.completed', interaction: { id, status, ...extra },
})
export function sse(frames: object[]) {
  return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\r\n\r\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
}
export const args = (id: string) => [
  start(0, { type: 'function_call', name: 'lookup', id, arguments: {} }),
  delta(0, { type: 'arguments_delta', arguments: '{"q":' }), delta(0, { type: 'arguments_delta', arguments: ' "北京"}' }), stop(0),
]
export const textOutput = (text: string) => [start(0, { type: 'model_output' }), delta(0, { type: 'text', text }), stop(0)]
export const generate = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'fallback' }] } }] }
export async function collect<T>(source: AsyncIterable<T>) {
  const events: T[] = []
  for await (const event of source) events.push(event)
  return events
}
export function history(messages: readonly HarnessModelMessage[], events: HarnessModelEvent[], result = 'done'): HarnessModelMessage[] {
  const calls = events.filter(e => e.type === 'tool_call').map(e => e.call)
  const text = events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')
  const continuation = events.find(e => e.type === 'provider_continuation')?.continuation
  return [...messages, { role: 'assistant', toolCalls: calls, providerContinuation: continuation, content: text ? [{ type: 'text', text }] : [] },
    ...calls.map(call => ({ role: 'tool' as const, toolResult: { callId: call.id, toolName: call.name, status: 'completed' as const, isError: false },
      content: [{ type: 'text' as const, text: result }] }))]
}
