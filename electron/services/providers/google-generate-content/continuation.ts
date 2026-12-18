// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isJsonObject, serializeCanonicalJson, type HarnessModelMessage, type HarnessProviderContinuation } from '@hongbaoshu/harness-core'
import { isOfficialGoogleVertexOpenApiBaseUrl, type ProviderRouteEndpoint } from '@shared/providers/providerDefaults'
import { resolveProviderCredentialRouteBaseUrl, type ProviderCredentialRouteInput } from '@shared/providers/googleVertex'
import type { ProviderConfig } from '../../ai/types'
import { fingerprintProviderContinuationEndpoint, readProviderContinuation, type ProviderContinuationScope } from '../protocol/provider-continuation'
import { providerWireJsonChunks } from '../protocol/provider-wire-json'
import { resolveGoogleGenerateContentEndpoint, usesOfficialGoogleGenerateContent } from './endpoint'
import type { GeminiPart } from './wire-client'

const publisherEndpoint = 'https://aiplatform.googleapis.com/publishers/google'
const officialScopes = new Set([fingerprintProviderContinuationEndpoint(publisherEndpoint)])

export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator'

function rememberOfficialEndpoint(url: string | undefined) {
  if (url && isOfficialGoogleVertexOpenApiBaseUrl(url)) {
    officialScopes.add(fingerprintProviderContinuationEndpoint(new URL(url).href))
  }
}

// V1 continuations persisted only a SHA-256. Authenticate old fingerprints against
// official endpoints in the credential pool, including before the first rotation.
export function rememberVertexPoolEndpoints(channelBaseUrl: ProviderRouteEndpoint | undefined, entries: readonly ProviderCredentialRouteInput[]) {
  if (typeof channelBaseUrl === 'string') rememberOfficialEndpoint(channelBaseUrl)
  for (const credential of entries) {
    try {
      rememberOfficialEndpoint(resolveProviderCredentialRouteBaseUrl({
        provider: 'google-vertex', channelBaseUrl, credential, credentialCount: entries.length,
      }))
    } catch { /* An unreadable sibling does not disable the selected route. */ }
  }
}

export function googleContinuationScope(
  config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl' | 'model'>>,
  overrideModel?: string,
): ProviderContinuationScope {
  const endpoint = resolveGoogleGenerateContentEndpoint(config, overrideModel)
  const official = endpoint.isVertex && usesOfficialGoogleGenerateContent({ ...config, model: overrideModel || config.model })
  if (official) rememberOfficialEndpoint(endpoint.canonicalEndpoint)
  return { provider: config.provider.trim().toLowerCase(), protocol: 'google-generate-content',
    modelId: endpoint.model, endpoint: official ? publisherEndpoint : endpoint.canonicalEndpoint }
}

function matchesPublisher(continuation: HarnessProviderContinuation, scope: ProviderContinuationScope) {
  return scope.endpoint === publisherEndpoint && continuation.schemaVersion === 1
    && continuation.protocol === scope.protocol && continuation.provider === scope.provider && continuation.modelId === scope.modelId
    && typeof continuation.data.endpointScope === 'string' && officialScopes.has(continuation.data.endpointScope)
}

export function readGoogleContinuation(message: HarnessModelMessage, scope: ProviderContinuationScope) {
  const exact = readProviderContinuation(message, scope)
  const legacy = message.providerContinuation
  return exact ?? (legacy && matchesPublisher(legacy, scope) ? legacy.data : undefined)
}

function wireSecretHash(value: unknown): string {
  const hash = createHash('sha256')
  for (const chunk of providerWireJsonChunks(value)) hash.update(chunk)
  return hash.digest('hex')
}

export function googleInteractionsContinuationScope(
  config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl' | 'model' | 'credentialIdentity' | 'authToken' | 'apiKey'>>,
  canonicalEndpoint: string,
  model: string,
): ProviderContinuationScope {
  const principal = config.credentialIdentity || wireSecretHash(config.authToken || config.apiKey)
  return {
    protocol: 'google-interactions',
    provider: config.provider.trim().toLowerCase(),
    endpoint: `${canonicalEndpoint}#${principal}`,
    modelId: model,
  }
}

/**
 * Losslessly lowers same-principal `google-interactions` continuation steps
 * back to `generateContent` parts when an Interactions session falls back
 * (e.g., `finalOutput`, `store: false`, `non_streaming`, or endpoint fallback),
 * preserving real `thought`/`thoughtSignature` and call IDs instead of
 * synthesizing `skip_thought_signature_validator`.
 */
function interactionPublicOutputKey(message: Readonly<HarnessModelMessage>): string | undefined {
  if (!message.content.every(part => part.type === 'text')) return undefined
  const text = message.content.map(part => part.text).join('')
  const calls = message.toolCalls ?? []
  return wireSecretHash([text, calls.map(call => [call.id, call.name, call.arguments ? serializeCanonicalJson(call.arguments) : call.argumentsJson])])
}

export function readGoogleInteractionsContinuationAsParts(
  message: Readonly<HarnessModelMessage>,
  interactionsScope: Readonly<ProviderContinuationScope>,
): { parts: GeminiPart[]; wireCallIds: (string | undefined)[] } | undefined {
  const data = readProviderContinuation(message, interactionsScope)
  if (!data || !Array.isArray(data.steps) || data.steps.length === 0) return undefined
  const expectedKey = interactionPublicOutputKey(message)
  if (!expectedKey || data.publicOutputKey !== expectedKey) return undefined
  const parts: GeminiPart[] = []
  const wireCallIds: (string | undefined)[] = []
  for (const step of data.steps) {
    if (!isJsonObject(step) || typeof step.type !== 'string') return undefined
    if (step.type === 'thought') {
      const signature = typeof step.signature === 'string' && step.signature.length > 0 ? step.signature : undefined
      let summaryText = ''
      if (Array.isArray(step.summary)) {
        for (const item of step.summary) {
          if (isJsonObject(item) && item.type === 'text' && typeof item.text === 'string') {
            summaryText += item.text
          }
        }
      }
      if (summaryText) {
        parts.push({ thought: true, text: summaryText, ...(signature ? { thoughtSignature: signature } : {}) })
      } else if (signature) {
        parts.push({ thought: true, thoughtSignature: signature })
      }
    } else if (step.type === 'function_call') {
      if (typeof step.name !== 'string' || !step.name.trim() || !isJsonObject(step.arguments)) return undefined
      const wireId = typeof step.id === 'string' && step.id.trim() ? step.id.trim() : undefined
      // Interactions attaches the signature to a separate thought. GenerateContent
      // validates it on the first call of the parallel batch, never on its peers.
      const thought = parts.at(-1)
      const first = wireCallIds.length === 0
      const signature = first && thought?.thought ? thought.thoughtSignature : undefined
      if (signature) {
        parts.pop()
        if (thought?.text) parts.push({ thought: true, text: thought.text })
      }
      parts.push({
        ...(first ? { thoughtSignature: signature ?? SKIP_THOUGHT_SIGNATURE_VALIDATOR } : {}),
        functionCall: {
          ...(wireId ? { id: wireId } : {}),
          name: step.name,
          args: step.arguments as Record<string, unknown>,
        },
      })
      wireCallIds.push(wireId)
    } else if (step.type === 'model_output') {
      if (!Array.isArray(step.content)) return undefined
      for (const item of step.content) {
        if (!isJsonObject(item) || item.type !== 'text' || typeof item.text !== 'string') return undefined
        parts.push({ text: item.text })
      }
    } else {
      // Server-tool or unrecognized Interactions step cannot be lowered losslessly.
      return undefined
    }
  }
  return parts.length > 0 ? { parts, wireCallIds } : undefined
}

export function vertexCredentialContinuationMatcher(config: ProviderConfig, modelId?: string) {
  if (config.provider !== 'google-vertex' || !usesOfficialGoogleGenerateContent({ ...config, model: modelId ?? config.model })) return undefined
  const scope = googleContinuationScope(config, modelId)
  return (continuation: HarnessProviderContinuation) => matchesPublisher(continuation, scope)
}
