// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import { fingerprintProviderContinuationEndpoint, type ProviderContinuationScope } from '../protocol/provider-continuation'

type ImageReceipt = Readonly<{
  provider: string
  modelId: string
  endpointScope: string
  value: 'enabled' | 'disabled'
}>

const summaryImage = Symbol('OpenAI summary image compression')

function lastReceipt(request: HarnessModelRequest, provider: string, modelId: string, endpoint?: string): ImageReceipt | undefined {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i]!
    const receipt = message.providerContinuation
    if (message.role !== 'assistant' || receipt?.schemaVersion !== 1 || receipt.protocol !== 'openai-responses'
      || receipt.provider !== provider || receipt.modelId !== modelId) continue
    const { endpointScope, imageContextCompression: value } = receipt.data
    if (typeof endpointScope === 'string' && (!endpoint || endpointScope === endpoint)
      && (value === 'enabled' || value === 'disabled')) return { provider, modelId, endpointScope, value }
  }
}

// An auxiliary summary strips native continuations. Carry only the effective
// setting and its scope until the summary lease resolves the actual endpoint.
export function summaryImageCompressionHint(request: HarnessModelRequest, provider?: string, model?: string) {
  if (provider !== 'openai' || !model) return {}
  const receipt = lastReceipt(request, provider, model)
  return receipt ? { [summaryImage]: receipt } : {}
}

// https://developers.openai.com/api/docs/guides/prompt-caching#switching-between-websocket-and-http-with-tool-images
export function replayImageCompression(
  request: HarnessModelRequest & { readonly [summaryImage]?: ImageReceipt },
  scope: ProviderContinuationScope,
) {
  const endpoint = fingerprintProviderContinuationEndpoint(scope.endpoint)
  const summary = request[summaryImage]
  if (summary) return summary.provider === scope.provider && summary.modelId === scope.modelId
    && summary.endpointScope === endpoint ? summary.value : undefined
  return lastReceipt(request, scope.provider, scope.modelId, endpoint)?.value
}
