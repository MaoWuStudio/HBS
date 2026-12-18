// SPDX-License-Identifier: MPL-2.0
import type { OpenAIResponsesStreamEvent } from './types'

type ResponsesLocalControlEvent = Extract<OpenAIResponsesStreamEvent, { type: 'hbs.steering' | 'hbs.continuation' }>

const localControlEvents = new WeakSet<ResponsesLocalControlEvent>()

export function markResponsesLocalControlEvent<T extends ResponsesLocalControlEvent>(event: T): T {
  localControlEvents.add(event)
  return event
}

export function isResponsesLocalControlEvent(event: ResponsesLocalControlEvent): boolean {
  return localControlEvents.has(event)
}
