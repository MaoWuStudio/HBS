// SPDX-License-Identifier: MPL-2.0
import type { HarnessEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { onTestFinished } from 'vitest'

import type { ProviderConfig } from '../../../ai/types'
import {
  createSseResponse,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  userTextMessage,
} from '../../test-support'
import { GoogleGenerateContentProvider } from '../provider'

export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

export function googleConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return createTestProviderConfig({
    provider: 'google',
    apiKey: 'AIza-test-key',
    model: 'gemini-4-hydrogen',
    maxTokens: undefined,
    ...overrides,
  })
}

export function vertexConfig(
  project = 'hbs-test',
  overrides: Partial<ProviderConfig> = {},
  location = 'global',
): ProviderConfig {
  return createTestProviderConfig({
    provider: 'google-vertex',
    apiKey: 'AQ.vertex-key',
    baseUrl: googleVertexBaseUrl(project, location),
    model: 'gemini-4-hydrogen',
    maxTokens: undefined,
    ...overrides,
  })
}

// Exercise GenerateContent on its stateless route. Interactions has separate wire replays.
export function generateContentFixture(
  config: Partial<ProviderConfig> = {},
  fetch?: typeof globalThis.fetch,
): GoogleGenerateContentProvider {
  const provider = new GoogleGenerateContentProvider(
    createTestProviderConfig({
      provider: config.provider ?? 'google',
      model: 'gemini-4-hydrogen',
      maxTokens: undefined,
      store: false,
      ...config,
    }),
    fetch,
  )
  onTestFinished(() => provider.destroy())
  return provider
}

export function geminiPrompt(overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest {
  return createTestHarnessModelRequest({
    requestId: 'req-1',
    modelId: undefined,
    systemPrompt: 'Follow system rules.',
    messages: [userTextMessage('Hello Gemini')],
    cacheHint: { key: 'cache-1', stablePrefixMessageCount: 0 },
    ...overrides,
  })
}

export async function readRequestJson(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  return JSON.parse(await new Request(input, init).text()) as Record<string, unknown>
}

export function sseTextCandidate(
  text = 'ok',
  usageMetadata?: Record<string, unknown>,
): Response {
  return createSseResponse([{
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }],
    ...(usageMetadata ? { usageMetadata } : {}),
  }])
}

export async function collectCoreEvents(
  source: AsyncIterable<HarnessEvent>,
): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = []
  for await (const event of source) events.push(event)
  return events
}
