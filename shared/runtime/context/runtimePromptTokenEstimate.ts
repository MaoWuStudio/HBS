// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '../../chat/workbenchMessageProtocol'
import { estimateModelJsonTokens, estimateModelTextTokens, resolveTextTokenFamily } from './providerTextTokenEstimate'
import type { RuntimePromptImage } from './runtimePromptImage'
import { estimateProviderImageTokens, type ProviderImageTokenModel } from './providerImageTokenEstimate'

export type RuntimePromptMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string
  images?: RuntimePromptImage[]
  toolCalls?: ToolCall[]
}

export function estimateRuntimePromptTokens(value: string | undefined, model?: string | null): number {
  return estimateModelTextTokens(value, resolveTextTokenFamily(model))
}

export function estimateRuntimePromptMessageTokens(
  messages: readonly RuntimePromptMessage[],
  imageTokenModel?: Readonly<ProviderImageTokenModel>,
): number {
  const family = resolveTextTokenFamily(imageTokenModel?.model)
  return messages.reduce((sum, message) => {
    const toolCallTokens = Array.isArray(message.toolCalls)
      ? message.toolCalls.reduce((toolSum, toolCall) => {
        const serialized = JSON.stringify({
          id: toolCall.id,
          name: toolCall.name,
          arguments: toolCall.arguments ?? {},
          status: toolCall.status,
          result: toolCall.result ?? '',
        })
        return toolSum + estimateModelJsonTokens(serialized, family)
      }, 0)
      : 0
    return sum
      + estimateModelTextTokens(message.content, family)
      + (message.images ?? []).reduce((imageSum, image) => (
        imageSum + estimateProviderImageTokens({ ...imageTokenModel, image }).tokens
      ), 0)
      + toolCallTokens
  }, 0)
}
