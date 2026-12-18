// SPDX-License-Identifier: MPL-2.0
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  readGoogleVertexEndpoint,
} from '@shared/providers/googleVertex'
export { supportsGoogleNativeFileSlicing } from '@shared/tools/mediaRead'
import {
  GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL,
  isOfficialGoogleGenerateContentBaseUrl,
} from '@shared/providers/providerDefaults'

import { supportsGeminiWriteControl } from '@shared/providers/capabilities/google'
import type { ProviderConfig } from '../../ai/types'

export const DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL = 'gemini-4-hydrogen'

export interface ResolvedGoogleGenerateContentEndpoint {
  readonly isVertex: boolean
  readonly vertexLocation?: string
  readonly model: string
  readonly vertexModelResource?: string
  readonly canonicalEndpoint: string
  readonly interactionsUrl: string
  readonly generateUrl: string
  readonly streamUrl: string
  readonly countTokensUrl: string
}

export function isGoogleVertexRoute(config: Readonly<Pick<ProviderConfig, 'provider'>>): boolean {
  return config.provider.trim().toLowerCase() === GOOGLE_VERTEX_PROVIDER_ID
}

export function stripGoogleModelPrefix(model: string): string {
  return model.trim().replace(/^(?:google|models)\//iu, '')
}

/** The Developer API writes by default. Vertex does not advertise this field. */
export function geminiCacheWriteControl(
  config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl' | 'protocolAdapterId' | 'oauthCredentials' | 'geminiCacheWritesEnabled'>>,
  model: string,
): { cacheControl?: { mode: 'OFF' } } {
  if (config.geminiCacheWritesEnabled !== false || config.protocolAdapterId || config.oauthCredentials
    || config.provider.trim().toLowerCase() !== 'google' || !isOfficialGoogleGenerateContentBaseUrl(config.baseUrl)
    || !supportsGeminiWriteControl(model)) return {}
  return { cacheControl: { mode: 'OFF' } }
}

export { isGooglePublisherModel, usesOfficialGoogleGenerateContent } from '@shared/providers/directModelProtocol'

export function normalizeGoogleGenerateContentBaseUrl(baseUrl?: string | null): string {
  const configured = baseUrl?.trim()
  if (!configured) return GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL
  const stripped = configured.replace(/\/+$/u, '').replace(/\/openai$/iu, '')
  if (isOfficialGoogleGenerateContentBaseUrl(stripped)) {
    return GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL
  }
  return stripped
}

export function resolveGoogleGenerateContentEndpoint(
  config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl' | 'model'>>,
  overrideModel?: string,
): ResolvedGoogleGenerateContentEndpoint {
  const bareModel = stripGoogleModelPrefix(
    overrideModel?.trim() || config.model?.trim() || DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL,
  )
  const encodedModel = encodeURIComponent(bareModel)
  if (isGoogleVertexRoute(config)) {
    const endpoint = readGoogleVertexEndpoint(config.baseUrl)
    // Vertex `v1beta1` is required for Gemini 4 continuationToken, native
    // media metadata (documentMetadata/audioMetadata/videoMetadata.contentLayers),
    // Gemini 3.8 TTS speechMetadata/speechConfig, and Gemini 3.5 Transcribe
    // audioTranscriptionConfig.
    const vertexBetaPath = new URL(endpoint.baseUrl).pathname
      .replace(/^\/v1(?:beta1)?\//u, '/v1beta1/')
    const publishersPrefix = `${endpoint.origin}${vertexBetaPath.replace(/\/endpoints\/openapi$/u, '/publishers/google/models/')}`
    const interactionsPath = vertexBetaPath.replace(/\/endpoints\/openapi$/u, '/interactions')
    const vertexModelResource = `projects/${endpoint.projectId}/locations/${endpoint.location}/publishers/google/models/${bareModel}`
    return Object.freeze({
      isVertex: true,
      vertexLocation: endpoint.location,
      model: bareModel,
      vertexModelResource,
      canonicalEndpoint: endpoint.baseUrl,
      interactionsUrl: `${endpoint.origin}${interactionsPath}`,
      generateUrl: `${publishersPrefix}${encodedModel}:generateContent`,
      streamUrl: `${publishersPrefix}${encodedModel}:streamGenerateContent?alt=sse`,
      countTokensUrl: `${publishersPrefix}${encodedModel}:countTokens`,
    })
  }
  const canonicalBase = normalizeGoogleGenerateContentBaseUrl(config.baseUrl)
  return Object.freeze({
    isVertex: false,
    model: bareModel,
    canonicalEndpoint: canonicalBase,
    interactionsUrl: `${canonicalBase}/interactions`,
    generateUrl: `${canonicalBase}/models/${encodedModel}:generateContent`,
    streamUrl: `${canonicalBase}/models/${encodedModel}:streamGenerateContent?alt=sse`,
    countTokensUrl: `${canonicalBase}/models/${encodedModel}:countTokens`,
  })
}
