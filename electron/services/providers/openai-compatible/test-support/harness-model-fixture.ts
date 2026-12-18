// SPDX-License-Identifier: MPL-2.0
import type OpenAI from 'openai'
import type {
  HarnessEvent,
  HarnessModelRequest,
  ObjectJsonSchema,
} from '@hongbaoshu/harness-core'
import { vi } from 'vitest'

import type { ProviderConfig } from '../../../ai/types'
import {
  ONE_PIXEL_PNG_BASE64,
  base64ImagePart,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  textPart,
  urlImagePart,
} from '../../test-support'
import {
  createOpenAICompatibleHarnessModel,
  type OpenAICompatibleHarnessModelClient,
} from '../openai-compatible-harness-model'

export const text = textPart
export const urlImage = urlImagePart
export const TOOL_RESULT_PNG_DATA = ONE_PIXEL_PNG_BASE64

export function toolResultImage() {
  return base64ImagePart({
    detail: 'high',
    name: 'tool-result.png',
  })
}

export const CONFIG: ProviderConfig = createTestProviderConfig({
  provider: 'openai',
  apiKey: 'test-key',
  model: 'gpt-5',
  maxTokens: 2_048,
  temperature: 0.2,
})

export const FINAL_OUTPUT_CONTRACT = Object.freeze({
  name: 'route_decision',
  jsonSchema: Object.freeze({
    type: 'object' as const,
    properties: Object.freeze({
      direction: Object.freeze({
        type: 'string' as const,
        enum: Object.freeze(['left', 'right']),
      }),
    }),
    required: Object.freeze(['direction']),
    additionalProperties: false as const,
  }),
})

export const OPTIONAL_FINAL_OUTPUT_CONTRACT = Object.freeze({
  name: 'optional_route_decision',
  jsonSchema: Object.freeze({
    type: 'object' as const,
    properties: Object.freeze({
      direction: Object.freeze({
        type: 'string' as const,
        enum: Object.freeze(['left', 'right']),
      }),
      note: Object.freeze({
        type: 'string' as const,
        minLength: 2,
        maxLength: 16,
      }),
      details: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({
          floor: Object.freeze({
            type: 'integer' as const,
            minimum: 1,
            maximum: 20,
          }),
          wing: Object.freeze({
            type: 'string' as const,
            minLength: 1,
          }),
        }),
        required: Object.freeze(['floor']),
      }),
      tags: Object.freeze({
        type: 'array' as const,
        items: Object.freeze({ type: 'string' as const, minLength: 1 }),
        minItems: 1,
        maxItems: 3,
      }),
      nullableMarker: Object.freeze({ type: 'null' as const }),
    }),
    required: Object.freeze(['direction']),
    additionalProperties: false as const,
    minProperties: 1,
    maxProperties: 5,
  }),
})

export function nestedObjectSchema(levels: number): ObjectJsonSchema {
  if (levels <= 1) {
    return { type: 'object', properties: {}, additionalProperties: false }
  }
  return {
    type: 'object',
    properties: { child: nestedObjectSchema(levels - 1) },
    required: ['child'],
    additionalProperties: false,
  }
}

export type CompletionCreate = (
  request: Record<string, unknown>,
  options?: Record<string, unknown>,
) => unknown

export function completionCreateMock(implementation: CompletionCreate) {
  return vi.fn(implementation)
}

export function clientWithCreate(create: CompletionCreate): OpenAICompatibleHarnessModelClient {
  return {
    chat: { completions: { create } },
  } as unknown as OpenAI
}

export function modelRequest(
  overrides: Partial<HarnessModelRequest> = {},
): HarnessModelRequest {
  return createTestHarnessModelRequest({
    modelId: 'gpt-5',
    cacheHint: Object.freeze({ key: 'stable-prefix-key', stablePrefixMessageCount: 0 }),
    ...overrides,
  })
}

export function completionStream(...chunks: readonly Record<string, unknown>[]) {
  return Promise.resolve({
    async *[Symbol.asyncIterator]() {
      for (const item of chunks) yield item
    },
  })
}

export function nonStreamCompletion(
  message: Record<string, unknown>,
  finishReason: string,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return Promise.resolve({
    id: 'chatcmpl-non-stream',
    object: 'chat.completion',
    created: 1,
    model: 'raw-test-model',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finishReason }],
    ...overrides,
  })
}

export function chunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'raw-test-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...overrides,
  }
}

export function usage() {
  return {
    prompt_tokens: 20,
    completion_tokens: 7,
    total_tokens: 27,
    prompt_tokens_details: { cached_tokens: 8 },
    completion_tokens_details: { reasoning_tokens: 3 },
  }
}

export async function collectCoreEvents(source: AsyncIterable<HarnessEvent>) {
  const events: HarnessEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

export function createModelWithClient(
  create: CompletionCreate,
  config: Readonly<ProviderConfig> = CONFIG,
) {
  const unregister = vi.fn()
  const registerAbortController = vi.fn(() => unregister)
  const getClient = vi.fn(() => clientWithCreate(create))
  return {
    model: createOpenAICompatibleHarnessModel({
      getClient,
      getConfig: () => config,
      registerAbortController,
    }),
    getClient,
    registerAbortController,
    unregister,
  }
}
