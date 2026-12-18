// SPDX-License-Identifier: MPL-2.0
import type {
  OpenAIResponsesProjectionEvent,
  OpenAIResponsesProviderTurn,
  OpenAIResponsesRequestBody,
  OpenAIResponsesStreamEvent,
  OpenAIResponsesTurnAssemblerOptions,
} from './types'
import { OpenAIResponsesTurnAssembler } from './stream-aggregator'
import { isResponsesLocalControlEvent } from './local-control-event'

export type CreateOpenAIResponsesStream = (
  request: Readonly<OpenAIResponsesRequestBody>,
  signal?: AbortSignal,
) => PromiseLike<AsyncIterable<OpenAIResponsesStreamEvent>>

export interface ConsumeOpenAIResponsesTurnOptions {
  readonly request: Readonly<OpenAIResponsesRequestBody>
  readonly createStream: CreateOpenAIResponsesStream
  readonly signal?: AbortSignal
  readonly assembler?: Readonly<OpenAIResponsesTurnAssemblerOptions>
  readonly onEvent?: (
    event: Readonly<OpenAIResponsesProjectionEvent>,
  ) => void | Promise<void>
}

export type StreamOpenAIResponsesTurnOptions = Omit<
  ConsumeOpenAIResponsesTurnOptions,
  'onEvent'
>

/**
 * Streams normalized Responses events while retaining the exact terminal turn
 * as the generator return value. Callers that need real-time UI projection can
 * consume this directly; callers that only need a completed turn use the
 * compatibility wrapper below.
 */
export async function* streamOpenAIResponsesTurn(
  options: Readonly<StreamOpenAIResponsesTurnOptions>,
): AsyncGenerator<OpenAIResponsesProjectionEvent, OpenAIResponsesProviderTurn> {
  const assembler = new OpenAIResponsesTurnAssembler(options.assembler)
  try {
    const stream = await options.createStream(options.request, options.signal)
    for await (const wireEvent of stream) {
      if ((wireEvent.type === 'hbs.steering' || wireEvent.type === 'hbs.continuation') && !isResponsesLocalControlEvent(wireEvent)) {
        throw new Error('Invalid Responses stream control event.')
      }
      if (wireEvent.type === 'hbs.steering') { yield { ...wireEvent, type: 'steering' }; continue }
      if (wireEvent.type === 'hbs.continuation') { yield { type: 'continuation_pending' }; continue }
      for (const event of assembler.accept(wireEvent)) {
        yield event
      }
    }
    return assembler.finalize({ cancelled: options.signal?.aborted === true })
  } catch (error) {
    if (options.signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) {
      return assembler.finalize({ cancelled: true })
    }
    throw error
  }
}

/**
 * Executes exactly one Responses model turn. Authentication refresh/retry is a
 * transport concern supplied by createStream; this protocol layer never
 * replays a request or invents Provider capability state.
 */
export async function consumeOpenAIResponsesTurn(
  options: Readonly<ConsumeOpenAIResponsesTurnOptions>,
): Promise<OpenAIResponsesProviderTurn> {
  const events = streamOpenAIResponsesTurn(options)
  let next = await events.next()
  while (!next.done) {
    await options.onEvent?.(next.value)
    next = await events.next()
  }
  return next.value
}
