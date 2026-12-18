// SPDX-License-Identifier: MPL-2.0
import type Anthropic from '@anthropic-ai/sdk'
import type { HarnessEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { vi } from 'vitest'

import type { ProviderConfig } from '../../../ai/types'
import {
  ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT,
  collectModelEvents,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  createTestToolCall,
  createTestToolResultMessage,
  textPart,
} from '../../test-support'
import {
  createAnthropicHarnessModel,
  type AnthropicHarnessMessageStream,
  type AnthropicHarnessModelTransport,
} from '../anthropic-harness-model'

export const text = textPart
export const toolCall = createTestToolCall
export const toolResult = createTestToolResultMessage
export const FINAL_OUTPUT = ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT
export { collectModelEvents }

export function anthropicConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return createTestProviderConfig({
    provider: 'anthropic',
    apiKey: undefined,
    model: 'claude-sonnet-4-6',
    maxTokens: 4096,
    ...overrides,
  })
}

export const CONFIG: ProviderConfig = anthropicConfig()

export function modelRequest(
  overrides: Partial<HarnessModelRequest> = {},
): HarnessModelRequest {
  return createTestHarnessModelRequest({
    modelId: 'claude-sonnet-4-6',
    ...overrides,
  })
}

export function finalMessage(input: Readonly<{
  content: readonly unknown[]
  stopReason?: string | null
  inputTokens?: number
  outputTokens?: number
}>): Anthropic.Messages.Message {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: input.content,
    stop_reason: input.stopReason === undefined ? 'end_turn' : input.stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: input.inputTokens ?? 10,
      output_tokens: input.outputTokens ?? 4,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 2,
    },
  } as unknown as Anthropic.Messages.Message
}

export function immediateStream(
  events: readonly unknown[],
  message: Anthropic.Messages.Message,
): AnthropicHarnessMessageStream {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event
    },
    finalMessage: async () => message,
  }
}

export async function collectCoreEvents(source: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = []
  for await (const event of source) events.push(event)
  return events
}

export function createModelWithTransport(
  transport: AnthropicHarnessModelTransport,
  getConfig: () => Readonly<ProviderConfig> = () => CONFIG,
) {
  const unregister = vi.fn()
  const registerAbortController = vi.fn(() => unregister)
  return {
    model: createAnthropicHarnessModel({
      getTransport: () => transport,
      getConfig,
      registerAbortController,
    }),
    registerAbortController,
    unregister,
  }
}

export function contentBlocks(message: Anthropic.Messages.MessageParam): readonly Record<string, unknown>[] {
  return Array.isArray(message.content)
    ? message.content as unknown as readonly Record<string, unknown>[]
    : []
}
