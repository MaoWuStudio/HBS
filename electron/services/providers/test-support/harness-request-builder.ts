// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessFinalOutputContract,
  HarnessModelEvent,
  HarnessModelMessage,
  HarnessModelRequest,
  HarnessToolCall,
  HarnessToolResultStatus,
  JsonObject,
} from '@hongbaoshu/harness-core'

export const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

export function textPart(value: string) {
  return Object.freeze({ type: 'text' as const, text: value })
}

export function base64ImagePart(
  overrides: Readonly<{
    data?: string
    mediaType?: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
    detail?: 'low' | 'high' | 'auto' | 'original'
    name?: string
    width?: number
    height?: number
  }> = {},
) {
  return Object.freeze({
    type: 'image' as const,
    source: Object.freeze({
      type: 'base64' as const,
      mediaType: overrides.mediaType ?? 'image/png',
      data: overrides.data ?? ONE_PIXEL_PNG_BASE64,
    }),
    detail: overrides.detail ?? 'original',
    name: overrides.name ?? 'pixel.png',
    width: overrides.width ?? 1,
    height: overrides.height ?? 1,
  })
}

export function urlImagePart(url: string) {
  return Object.freeze({
    type: 'image' as const,
    source: Object.freeze({ type: 'url' as const, url }),
  })
}

export function userTextMessage(value = 'Hello'): HarnessModelMessage {
  return Object.freeze({
    role: 'user' as const,
    content: Object.freeze([textPart(value)]),
  })
}

export function createTestHarnessModelRequest(
  overrides: Partial<HarnessModelRequest> = {},
): HarnessModelRequest {
  return Object.freeze({
    sessionId: 'session-1',
    turnId: 'turn-1',
    modelId: 'test-model',
    messages: Object.freeze([userTextMessage('Hello')]),
    context: Object.freeze([]),
    tools: Object.freeze([]),
    cacheHint: Object.freeze({ key: 'stable-prefix', stablePrefixMessageCount: 0 }),
    signal: new AbortController().signal,
    ...overrides,
  })
}

export function createTestToolCall(
  id: string,
  name = 'read',
  args: JsonObject = Object.freeze({ path: `${id}.txt` }),
): HarnessToolCall {
  return Object.freeze({
    id,
    name,
    arguments: args,
    argumentsJson: JSON.stringify(args),
  })
}

export function createTestToolResultMessage(
  call: Readonly<HarnessToolCall>,
  resultText: string,
  status: HarnessToolResultStatus = 'completed',
): HarnessModelMessage {
  return Object.freeze({
    role: 'tool' as const,
    content: Object.freeze([textPart(resultText)]),
    toolResult: Object.freeze({
      callId: call.id,
      toolName: call.name,
      status,
      isError: status !== 'completed',
    }),
  })
}

export function createTestFinalOutputContract(
  overrides: Partial<HarnessFinalOutputContract> = {},
): Readonly<HarnessFinalOutputContract> {
  return Object.freeze({
    ...ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT,
    ...overrides,
  })
}

export const ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT: Readonly<HarnessFinalOutputContract> = Object.freeze({
  name: 'route_guidance',
  jsonSchema: Object.freeze({
    type: 'object' as const,
    properties: Object.freeze({
      direction: Object.freeze({ type: 'string' as const }),
    }),
    required: Object.freeze(['direction']),
    additionalProperties: false,
  }),
})

export async function collectModelEvents(
  stream: AsyncIterable<HarnessModelEvent>,
): Promise<HarnessModelEvent[]> {
  const events: HarnessModelEvent[] = []
  for await (const event of stream) {
    events.push(event)
  }
  return events
}
