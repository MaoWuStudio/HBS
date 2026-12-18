// SPDX-License-Identifier: MPL-2.0
import { vi } from 'vitest'
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { ProviderConfig } from '../../../ai/types'
import type { ProviderOAuthCredentials } from '../../auth/provider-oauth'
import type { ConnectResponsesSocket } from '../../openai-responses/responses-websocket'
import { collectModelEvents, createTestHarnessModelRequest } from '../../test-support'
import { createOpenAICodexHarnessModel } from '../openai-codex-harness-model'

export const codexTestConfig: ProviderConfig = { provider: 'openai-codex', model: 'gpt-5.5', maxTokens: 4096 }
export const codexTestCredentials: ProviderOAuthCredentials = {
  provider: 'openai-codex', credentialId: 'account-1', accountId: 'chatgpt-account-1',
  access: 'access-token', refresh: 'refresh-token', expires: Date.now() + 60_000,
}

export function codexTestRequest(overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest {
  return createTestHarnessModelRequest({
    modelId: codexTestConfig.model,
    cacheHint: { key: 'stable-prefix-1', stablePrefixMessageCount: 0 },
    ...overrides,
  })
}

export const collectCodexEvents = collectModelEvents

export function completedCodexResponse(output: readonly Record<string, unknown>[], id = 'resp-1') {
  const response = { id, status: 'completed', output }
  return [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response },
  ]
}

export function createCodexResponsesFixture(options: {
  config?: ProviderConfig
  closeAfterReply?: boolean
  reply: (step: number, frame: Readonly<Record<string, unknown>>) => readonly Record<string, unknown>[]
}) {
  const frames: Record<string, unknown>[] = []
  const connections: Array<{ url: string; headers: Headers; close: ReturnType<typeof vi.fn> }> = []
  const resolveCredentials = vi.fn(async (): Promise<ProviderOAuthCredentials | null> => codexTestCredentials)
  const unregister = vi.fn()
  const registerAbortController = vi.fn(() => unregister)
  const connectResponsesSocket: ConnectResponsesSocket = (url, headers, observer) => {
    const close = vi.fn()
    connections.push({ url: String(url), headers: new Headers(headers), close })
    queueMicrotask(() => observer.opened())
    return { readyState: 1, close, send(data) {
      const frame = JSON.parse(String(data)) as Record<string, unknown>
      frames.push(frame)
      const events = options.reply(frames.length, frame)
      queueMicrotask(() => {
        for (const event of events) observer.message(JSON.stringify(event))
        if (options.closeAfterReply) observer.failed(new Error('WebSocket ended before a terminal response'), 1000)
      })
    } }
  }
  const model = createOpenAICodexHarnessModel({
    getConfig: () => options.config ?? codexTestConfig, resolveCredentials, registerAbortController, connectResponsesSocket,
  })
  return { model, frames, connections, resolveCredentials, registerAbortController, unregister, close: () => model.close() }
}
