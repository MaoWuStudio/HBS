// SPDX-License-Identifier: MPL-2.0
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  readGoogleVertexEndpoint,
  stripGoogleVertexAnthropicModelPrefix,
} from '@shared/providers/googleVertex'

import type { ProviderConfig } from '../../ai/types'
import { createGoogleVertexFetch } from '../auth/google-vertex-auth'

export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16' as const
export const DEFAULT_VERTEX_ANTHROPIC_MODEL = 'claude-sonnet-4-6@default' as const

export interface ResolvedGoogleVertexAnthropicEndpoint {
  readonly canonicalEndpoint: string
  readonly origin: string
  readonly projectId: string
  readonly location: string
  readonly model: string
  readonly vertexModelResource: string
  readonly rawPredictUrl: string
  readonly streamRawPredictUrl: string
  readonly countTokensUrl: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isGoogleVertexProvider(
  config: Readonly<Pick<ProviderConfig, 'provider'>>,
): boolean {
  return config.provider.trim().toLowerCase() === GOOGLE_VERTEX_PROVIDER_ID
}

export { usesOfficialGoogleVertexAnthropic } from '@shared/providers/directModelProtocol'

export function resolveGoogleVertexAnthropicEndpoint(
  config: Readonly<Pick<ProviderConfig, 'baseUrl' | 'model'>>,
  overrideModel?: string,
): ResolvedGoogleVertexAnthropicEndpoint {
  const endpoint = readGoogleVertexEndpoint(config.baseUrl)
  const bareModel = stripGoogleVertexAnthropicModelPrefix(
    overrideModel?.trim() || config.model?.trim() || DEFAULT_VERTEX_ANTHROPIC_MODEL,
  )
  if (!bareModel || bareModel.includes('/')) {
    throw new Error('google_vertex_anthropic_model_invalid')
  }
  const encodedModel = encodeURIComponent(bareModel)
  const publishersPrefix = endpoint.baseUrl.replace(/\/endpoints\/openapi$/u, '/publishers/anthropic/models/')
  const vertexModelResource = `projects/${endpoint.projectId}/locations/${endpoint.location}/publishers/anthropic/models/${bareModel}`
  return Object.freeze({
    canonicalEndpoint: endpoint.baseUrl,
    origin: endpoint.origin,
    projectId: endpoint.projectId,
    location: endpoint.location,
    model: bareModel,
    vertexModelResource,
    rawPredictUrl: `${publishersPrefix}${encodedModel}:rawPredict`,
    streamRawPredictUrl: `${publishersPrefix}${encodedModel}:streamRawPredict`,
    countTokensUrl: `${publishersPrefix}count-tokens:rawPredict`,
  })
}

export function prepareVertexAnthropicRequest(
  baseUrl: string | undefined, fallbackModel: string | undefined, path: string, body: unknown,
) {
  if (!isRecord(body) || (path !== '/v1/messages' && path !== '/v1/messages/count_tokens')) {
    throw new Error('google_vertex_anthropic_request_invalid')
  }
  const { model, stream, anthropic_version, ...parameters } = body
  const resolved = resolveGoogleVertexAnthropicEndpoint({ baseUrl,
    model: typeof model === 'string' && model.trim() ? model : fallbackModel })
  const version = typeof anthropic_version === 'string' && anthropic_version ? anthropic_version : VERTEX_ANTHROPIC_VERSION
  const counting = path === '/v1/messages/count_tokens'
  const url = counting ? resolved.countTokensUrl : stream === true ? resolved.streamRawPredictUrl : resolved.rawPredictUrl
  return {
    path: new URL(url).pathname,
    body: { ...parameters, anthropic_version: version, ...(counting ? { model: resolved.model } : {}), ...(stream === true ? { stream } : {}) },
  }
}

export function createGoogleVertexAnthropicFetch(input: Readonly<{
  credential: string
  baseUrl: string | undefined
  fallbackModel?: string
  hostFetch: typeof fetch
  now?: () => number
}>): typeof fetch {
  const endpoint = readGoogleVertexEndpoint(input.baseUrl)
  const vertexFetch = createGoogleVertexFetch(
    input.credential,
    input.baseUrl,
    input.hostFetch,
    input.now,
  )
  return async (target, init) => {
    const original = target instanceof Request ? target : undefined
    const rawUrl = original ? Reflect.get(Request.prototype, 'url', original) as string : String(target)
    const method = (init?.method ?? original?.method ?? 'GET').toUpperCase()
    const signal = init?.signal === undefined ? original?.signal : init.signal
    signal?.throwIfAborted()
    const url = new URL(rawUrl)
    if (
      url.origin !== endpoint.origin
      || url.username
      || url.password
      || method !== 'POST'
      || url.search !== ''
    ) {
      throw new Error('google_vertex_credential_destination_invalid')
    }
    const headers = new Headers(init?.headers ?? original?.headers)
    headers.delete('x-api-key')
    headers.delete('anthropic-version')
    headers.delete('content-length')
    let body: BodyInit | null | undefined = init?.body !== undefined ? init.body : original?.body
    if (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens') {
      // Direct fetch callers do not pass through the SDK's object preparation.
      const parsedBody = typeof body === 'string'
        ? JSON.parse(body) as unknown
        : await new Request(rawUrl, { method: 'POST', headers, body }).json()
      const projected = prepareVertexAnthropicRequest(input.baseUrl, input.fallbackModel, url.pathname, parsedBody)
      url.pathname = projected.path
      body = JSON.stringify(projected.body)
    }
    const prefix = new URL(endpoint.baseUrl).pathname.replace(/\/endpoints\/openapi$/u, '/publishers/anthropic/models/')
    const action = url.pathname.slice(prefix.length)
    if (!url.pathname.startsWith(prefix) || !/^[^/]+:(?:streamRawPredict|rawPredict)$/u.test(action)) {
      throw new Error('google_vertex_credential_destination_invalid')
    }
    const resource = decodeURIComponent(url.pathname.replace(/^\/v1(?:beta1)?\//u, '').replace(/:(?:streamRawPredict|rawPredict)$/u, ''))
    headers.set('x-goog-request-params', `${action === 'count-tokens:rawPredict' ? 'endpoint' : 'model'}=${encodeURIComponent(resource)}`)
    const isStreamBody = typeof ReadableStream !== 'undefined' && body instanceof ReadableStream
    return vertexFetch(url, {
      method: 'POST',
      headers,
      body,
      ...(signal ? { signal } : {}),
      ...(isStreamBody ? { duplex: 'half' } : {}),
    } as RequestInit)
  }
}
