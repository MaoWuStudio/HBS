// SPDX-License-Identifier: MPL-2.0
import { assertNormalizedHarnessIdentifier, validateReplayableHarnessToolCall } from '../protocol/harness-model-primitives'
import OpenAI from 'openai'
import { type HarnessModelRequest, type HarnessToolCall } from '@hongbaoshu/harness-core'
import { isOfficialQwenHost } from '@shared/providers/openaiProtocol'
import { OPENAI_COMPATIBLE_LEGACY_FALLBACK_MODEL } from '@shared/providers/providerDefaults'
import type { ProviderConfig } from '../../ai/types'
import { isModernOpenAIGptModel, isOfficialOpenAIAPIRoute } from '../openai-responses/model-policy'

export type OpenAICompatibleHarnessModelClient = OpenAI

export interface CreateOpenAICompatibleHarnessModelOptions {
  readonly getClient: (request: Readonly<HarnessModelRequest>, wrapFetch?: (send: typeof fetch) => typeof fetch, observeAuthHeaders?: (headers: Headers) => void) => OpenAICompatibleHarnessModelClient | null
  readonly getConfig: () => Readonly<ProviderConfig>
  readonly registerAbortController: (
    sessionId: string,
    controller: AbortController,
  ) => (() => void)
}

export function integrationError(path: string, message: string): never {
  throw new TypeError(
    `Invalid Harness Core OpenAI-compatible projection at ${path}: ${message}`,
  )
}

export function requiredIdentifier(value: unknown, path: string): string {
  return assertNormalizedHarnessIdentifier(value, path, integrationError)
}

export function usesNativeGPT6Chat(config: Readonly<ProviderConfig>, model: string): boolean {
  return !config.protocolAdapterId && isOfficialOpenAIAPIRoute(config) && isModernOpenAIGptModel(model)
}

export function projectHistoricalToolCall(
  call: Readonly<HarnessToolCall>,
  path: string,
): Readonly<{
  id: string
  name: string
  wire: Readonly<Record<string, unknown>>
}> {
  const validated = validateReplayableHarnessToolCall(call, path, integrationError)
  return Object.freeze({
    id: validated.id,
    name: validated.name,
    wire: Object.freeze({
      id: validated.id,
      type: 'function' as const,
      function: Object.freeze({
        name: validated.name,
        arguments: validated.argumentsJson,
      }),
    }),
  })
}

export function isOfficialCompatibleJsonSchemaEndpoint(provider: string, baseUrl: string | undefined): boolean {
  const trimmed = baseUrl?.trim()
  if (!trimmed) return true
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false
    const host = parsed.hostname.toLowerCase()
    if (provider === 'google') return host === 'generativelanguage.googleapis.com'
    if (provider === 'qwen') return isOfficialQwenHost(host)
    if (provider === 'moonshotai') return host === 'api.moonshot.cn' || host === 'api.moonshot.ai'
    return false
  } catch {
    return false
  }
}

export function isLiveRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function configuredOpenAICompatibleModel(config: Readonly<ProviderConfig>): string | undefined {
  const model = config.model?.trim()
  if (model || isOfficialOpenAIAPIRoute(config)) return model || undefined
  return OPENAI_COMPATIBLE_LEGACY_FALLBACK_MODEL
}

export function resolveOpenAICompatibleModel(config: Readonly<ProviderConfig>, modelId?: string): string {
  const model = modelId?.trim() || configuredOpenAICompatibleModel(config)
  if (!model) integrationError('modelId', 'Choose a model for this OpenAI channel.')
  return model
}
