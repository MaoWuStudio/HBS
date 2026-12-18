// SPDX-License-Identifier: MPL-2.0
import type { ChatCompletionDelta } from './chat-completion'
import { createDecoder } from './decoders'
import { buildModelRequest, type ModelInput, type ModelSettings, type ModelProtocol } from './request'
import { SseLines } from './sse-lines'
import type { ModelCall, ModelTurn } from './turn'
import type { UsageEvent } from './usage'
import { isRecord } from './values'

export interface ModelTransport {
  (request: {
    protocol: ModelProtocol
    model: string
    body: Record<string, unknown>
    stream: boolean
    signal?: AbortSignal
  }): unknown
}

export type ModelOptions = ModelSettings & (
  | { send: ModelTransport }
  | { url: string; headers?: HeadersInit; fetch?: typeof fetch }
)

type Input = ModelInput & { readonly signal?: AbortSignal }

export type ModelEvent = ChatCompletionDelta | UsageEvent
  | { type: 'tool_call'; call: ModelCall }
  | { type: 'provider_continuation'; continuation: {
      schemaVersion: 1; provider: string; protocol: string; modelId: string; data: NonNullable<ModelTurn['native']>
    } }
  | { type: 'done'; finishReason: string; nextAction: 'complete' | 'host_tools' | 'incomplete'
      outcome?: { status: 'incomplete'; reason: string; retryable: boolean } }

function parsePayload(text: string): unknown {
  // Native JSON syntax errors can quote arbitrary pieces of the upstream body.
  try { return JSON.parse(text) as unknown } catch { throw new SyntaxError('Invalid model response JSON.') }
}

async function* sse(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const lines = new SseLines()
  let data: string[] = []
  let ended = false
  try {
    while (!ended) {
      const result = await reader.read()
      ended = result.done
      for (const line of lines.read(result.value)) {
        if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        if (line || !data.length) continue
        const payload = data.join('\n')
        data = []
        if (payload.trim() === '[DONE]') return
        if (payload.trim()) yield parsePayload(payload)
      }
    }
    const tail = data.join('\n')
    if (tail.trim() && tail.trim() !== '[DONE]') yield parsePayload(tail)
  } finally {
    try { if (!ended) await reader.cancel() } finally { reader.releaseLock() }
  }
}

function transport(options: ModelOptions): ModelTransport {
  if ('send' in options) return options.send
  return async ({ body, signal, stream }) => {
    const headers = new Headers(options.headers)
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
    if (!headers.has('Accept')) headers.set('Accept', stream ? 'text/event-stream' : 'application/json')
    const response = await (options.fetch ?? globalThis.fetch)(options.url, {
      method: 'POST', headers, body: JSON.stringify(body), ...(signal ? { signal } : {}),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Model request failed (HTTP ' + response.status + ').')
    }
    if (!stream) return parsePayload(await response.text())
    if (!response.body) throw new Error('Model response has no stream.')
    return sse(response.body)
  }
}

function isStream(value: unknown): value is AsyncIterable<unknown> {
  return value != null && typeof value === 'object' && typeof Reflect.get(value, Symbol.asyncIterator) === 'function'
}

// One frame can produce several events. A consumer may cancel between any two.
function* deltas(events: readonly ChatCompletionDelta[], signal?: AbortSignal) {
  for (const event of events) {
    yield event
    signal?.throwIfAborted()
  }
}

/** A model handles a single sampling request. The host owns conversation history and tool execution. */
export function createModel(options: ModelOptions) {
  const send = transport(options)
  async function* sample(input: Input): AsyncGenerator<ChatCompletionDelta, ModelTurn> {
    const { signal } = input
    signal?.throwIfAborted()
    const streaming = options.stream ?? true
    const model = input.modelId ?? options.model
    const payload = await send({
      protocol: options.protocol, model, body: buildModelRequest(options, input),
      stream: streaming, ...(signal ? { signal } : {}),
    })
    const decoder = createDecoder(options.protocol, {
      model, provider: options.provider, url: 'url' in options ? options.url : undefined,
      reasoning: input.reasoning?.enabled,
    })
    if (isStream(payload)) {
      for await (const frame of payload) {
        signal?.throwIfAborted()
        yield* deltas(decoder.accept(frame, true), signal)
        // These protocols settle at a terminal frame. The HTTP connection can stay open.
        // Chat Completions instead permits a usage-only frame after finish_reason.
        if (isRecord(frame) && (
          (options.protocol === 'responses' && (frame.type === 'response.completed' || frame.type === 'response.incomplete'))
          || (options.protocol === 'anthropic_messages' && frame.type === 'message_stop')
        )) break
      }
    } else {
      signal?.throwIfAborted()
      yield* deltas(decoder.accept(payload, false), signal)
    }
    signal?.throwIfAborted()
    return decoder.finish()
  }

  return {
    capabilities: { toolCalls: true, reasoning: false },
    async complete(input: Input | string): Promise<ModelTurn> {
      const source = sample(typeof input === 'string' ? { messages: [{ role: 'user', content: input }] } : input)
      for (;;) {
        const result = await source.next()
        if (result.done) return result.value
      }
    },
    async *stream(input: Input): AsyncGenerator<ModelEvent> {
      const turn = yield* sample(input)
      const { signal } = input
      signal?.throwIfAborted()
      if (turn.usage) yield { type: 'usage', usage: turn.usage, final: turn.usageFinal ?? true }
      signal?.throwIfAborted()
      if (turn.native) yield { type: 'provider_continuation', continuation: {
        schemaVersion: 1, provider: options.provider ?? options.protocol, protocol: options.protocol,
        modelId: input.modelId ?? options.model, data: turn.native,
      } }
      for (const call of turn.toolCalls) {
        signal?.throwIfAborted()
        yield { type: 'tool_call', call }
      }
      signal?.throwIfAborted()
      const finishReason = turn.finishReason
      if (finishReason === 'length' || finishReason === 'content_filter') {
        yield { type: 'done', finishReason, nextAction: 'incomplete',
          outcome: { status: 'incomplete', reason: finishReason === 'length' ? 'max_tokens' : finishReason, retryable: true } }
      } else {
        yield { type: 'done', finishReason, nextAction: turn.toolCalls.length ? 'host_tools' : 'complete' }
      }
    },
  }
}
