// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelRequest, JsonObject } from '@hongbaoshu/harness-core'
import { vi } from 'vitest'

import type { ProviderConfig } from '../../../ai/types'
import {
  ONE_PIXEL_PNG_BASE64,
  ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT,
  base64ImagePart,
  collectModelEvents,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  createTestToolCall,
  createTestToolResultMessage,
  textPart,
  userTextMessage,
} from '../../test-support'
import {
  createResponsesHarnessModel,
  type ResponsesHarnessModelTransport,
} from '../harness-model'
import type { OpenAIResponsesStreamEvent } from '../index'

export const text = textPart
export const PIXEL = ONE_PIXEL_PNG_BASE64
export const image = base64ImagePart()
export const FINAL_OUTPUT = ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT

export const CONFIG: ProviderConfig = createTestProviderConfig({
  provider: 'xai',
  apiKey: undefined,
  model: 'grok-4.5',
  maxTokens: 4096,
  temperature: 0.2,
})

export function modelRequest(
  overrides: Partial<HarnessModelRequest> = {},
): HarnessModelRequest {
  return createTestHarnessModelRequest({
    modelId: 'grok-4.5',
    ...overrides,
  })
}

export function wireEvent(value: Record<string, unknown>): OpenAIResponsesStreamEvent {
  return value as unknown as OpenAIResponsesStreamEvent
}

export function functionCallOutput(
  id: string,
  callId: string,
  name: string,
  argumentsJson: string,
): Record<string, unknown> {
  return {
    id,
    type: 'function_call',
    call_id: callId,
    name,
    arguments: argumentsJson,
    status: 'completed',
  }
}

export function assistantMessageOutput(
  value: string,
  overrides: JsonObject = {},
): JsonObject {
  return {
    type: 'message',
    id: 'message-1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: value, annotations: [] }],
    ...overrides,
  }
}

export function completedResponse(
  output: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'resp-1',
    object: 'response',
    created_at: 0,
    model: 'grok-4.5',
    output_text: '',
    output,
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: null,
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: 'auto',
    tools: [],
    top_p: null,
    status: 'completed',
    ...overrides,
  }
}

export function completedEvent(
  output: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): OpenAIResponsesStreamEvent {
  return wireEvent({
    type: 'response.completed',
    response: completedResponse(output, overrides),
    sequence_number: 10,
  })
}

export function failedEvent(
  error: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
  output: readonly Record<string, unknown>[] = [],
): OpenAIResponsesStreamEvent {
  return wireEvent({
    type: 'response.failed',
    response: completedResponse(output, { status: 'failed', error, ...overrides }),
  })
}

export function outputTextDeltaEvent(
  delta: string,
  overrides: Record<string, unknown> = {},
): OpenAIResponsesStreamEvent {
  return wireEvent({
    type: 'response.output_text.delta',
    item_id: 'message-1',
    output_index: 0,
    content_index: 0,
    delta,
    logprobs: [],
    sequence_number: 0,
    ...overrides,
  })
}

export function outputTextDoneEvent(value: string): OpenAIResponsesStreamEvent {
  return wireEvent({
    type: 'response.output_text.done',
    item_id: 'message-1',
    output_index: 0,
    content_index: 0,
    text: value,
    logprobs: [],
    sequence_number: 1,
  })
}

export function immediateStream(events: readonly OpenAIResponsesStreamEvent[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event
    },
  }
}

export function createModelWithTransport(
  transport: ResponsesHarnessModelTransport,
  getConfig: () => Readonly<ProviderConfig> = () => CONFIG,
) {
  const unregister = vi.fn()
  const registerAbortController = vi.fn(() => unregister)
  return {
    model: createResponsesHarnessModel({
      getTransport: () => transport,
      getConfig,
      registerAbortController,
    }),
    registerAbortController,
    unregister,
  }
}

export {
  base64ImagePart,
  collectModelEvents,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  createTestToolCall,
  createTestToolResultMessage,
  userTextMessage,
}
