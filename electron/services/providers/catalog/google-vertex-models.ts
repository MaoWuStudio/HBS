// SPDX-License-Identifier: MPL-2.0
import type { ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import { supportsGeminiCatalogThinking } from '@shared/providers/capabilities/google'
import {
  isGoogleVertexAnthropicModel,
  readGoogleVertexEndpoint,
  stripGoogleVertexAnthropicModelPrefix,
} from '@shared/providers/googleVertex'
import { VERTEX_ANTHROPIC_VERSION } from '../anthropic/vertex-anthropic-endpoint'
import { claude56Limits } from '@shared/providers/capabilities/anthropic'
import { createGoogleVertexFetch } from '../auth/google-vertex-auth'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { createModelCatalogRequestSignal, type ModelCatalogRequestOptions } from './model-catalog-request'

// Current public Gemini 4 and Gemini 3 reference chat models. Bound Cloud API
// keys support Model APIs, while ListPublisherModels rejects them with HTTP 401.
// Sources: docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/*.
const REFERENCE_MODELS = [
  { id: 'google/gemini-helium', displayName: 'Gemini Helium' },
  { id: 'google/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
  { id: 'google/gemini-4-neon', displayName: 'Gemini 4 Neon' },
  { id: 'google/gemini-4-argon', displayName: 'Gemini 4 Argon' },
  { id: 'google/gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
  { id: 'google/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash' },
  { id: 'google/gemini-3.7-flash', displayName: 'Gemini 3.7 Flash' },
  { id: 'google/gemini-3.6-flash', displayName: 'Gemini 3.6 Flash' },
  { id: 'google/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash' },
  { id: 'google/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite' },
  { id: 'google/gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview' },
  { id: 'google/gemini-3.1-flash-lite', displayName: 'Gemini 3.1 Flash-Lite' },
]

const GEMINI_MULTIMODAL_INPUTS = Object.freeze(['audio', 'image', 'pdf', 'text', 'video'] as const)

const REFERENCE_DISPLAY_NAMES = new Map(
  REFERENCE_MODELS.map(model => [model.id.replace(/^google\//u, ''), model.displayName]),
)

type GoogleVertexContextLimit = {
  sourceUrl: string
  /** Foreground output segment limit. Long decodes require a separate continuation protocol. */
  outputTokenLimit?: number
  inputModalities?: readonly string[]
} & ({ contextWindow: number } | { inputTokenLimit: number })

const GOOGLE_CLOUD_MODELS = 'https://docs.cloud.google.com/gemini-enterprise-agent-platform/models'
// Google Cloud documents a shared context window for its Live API models.
const LIVE_CONTEXT_WINDOW = {
  contextWindow: 128_000,
  sourceUrl: `${GOOGLE_CLOUD_MODELS}/live-api/start-manage-session`,
}

// Published Google Cloud / Gemini API limits for exact IDs. Model Garden discovery does not expose them.
const CONTEXT_LIMITS = new Map<string, GoogleVertexContextLimit>([
  ...REFERENCE_MODELS.map(({ id }) => {
    const model = id.slice('google/'.length)
    const page = model.slice('gemini-'.length).replaceAll('.', '-').replace(/-preview$/u, '')
    return [model, {
      contextWindow: 1_048_576, outputTokenLimit: 65_536, inputModalities: GEMINI_MULTIMODAL_INPUTS,
      sourceUrl: `${GOOGLE_CLOUD_MODELS}/gemini/${page}`,
    }] as const
  }),
  ['gemini-3.8-flash-tts', {
    inputTokenLimit: 8_192, sourceUrl: `${GOOGLE_CLOUD_MODELS}/gemini/3-8-flash-tts`,
  }],
  ['gemini-3.8-flash-lite-tts', {
    inputTokenLimit: 8_192, sourceUrl: `${GOOGLE_CLOUD_MODELS}/gemini/3-8-flash-lite-tts`,
  }],
  ['gemini-embedding-2', {
    inputTokenLimit: 8_192, sourceUrl: `${GOOGLE_CLOUD_MODELS}/gemini/embedding-2`,
  }],
  ['gemini-omni-1.2-flash', {
    inputTokenLimit: 131_072, sourceUrl: `${GOOGLE_CLOUD_MODELS}/gemini/omni-1-2-flash`,
  }],
  ['gemini-3.8-live', LIVE_CONTEXT_WINDOW],
  ['gemini-3.8-live-extended-thinking', LIVE_CONTEXT_WINDOW],
  ['gemini-3.5-transcribe-live', LIVE_CONTEXT_WINDOW],
])

export function lookupGoogleVertexContextLimit(modelId: string): GoogleVertexContextLimit | undefined {
  if (modelId.startsWith('anthropic/')) return claude56Limits(modelId)
  return CONTEXT_LIMITS.get(modelId.trim().replace(/^(?:google|models)\//iu, '').toLowerCase())
}

export function lookupOfficialGoogleModelInputModalities(modelId: string): readonly string[] | undefined {
  return lookupGoogleVertexContextLimit(modelId)?.inputModalities
}

export function lookupGoogleVertexDisplayName(modelId: string) {
  return REFERENCE_DISPLAY_NAMES.get(modelId.trim().replace(/^(?:google|models)\//iu, '').toLowerCase())
}

async function readResponse(response: Response, operation: string, credential: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const value: unknown = await response.json().catch(() => undefined)
  signal?.throwIfAborted()
  const data = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  if (!response.ok) {
    const error = data?.error
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? `: ${error.message.split(credential).join('[redacted]')}` : ''
    throw new Error(`Vertex AI ${operation} ${response.status}${message}`)
  }
  if (!data) throw new Error('google_vertex_models_response_invalid')
  return data
}

/** Vertex exposes publisher models through Model Garden, not OpenAI's /models. */
export async function fetchGoogleVertexModels(credential: string, baseUrl: string | undefined, options: ModelCatalogRequestOptions = {}): Promise<ProviderCatalogModel[]> {
  const signal = createModelCatalogRequestSignal(options)
  const endpoint = readGoogleVertexEndpoint(baseUrl)
  if (!credential.trim().startsWith('{')) {
    return REFERENCE_MODELS.map(model => ({ ...model, provider: 'google', supportsThinking: true, contextWindowStatus: 'unknown', catalogSource: 'official_reference' }))
  }
  const requestFetch = createGoogleVertexFetch(credential, baseUrl, resolveProviderHostFetch())
  const url = new URL('/v1beta1/publishers/google/models', endpoint.origin)
  url.searchParams.set('pageSize', '100')
  const pages = new Set<string>()
  const models = new Map<string, ProviderCatalogModel>()
  while (true) {
    signal?.throwIfAborted()
    const response = await requestFetch(url, { signal })
    const data = await readResponse(response, 'models', credential, signal)
    if (!Array.isArray(data.publisherModels)
      || (data.nextPageToken !== undefined && typeof data.nextPageToken !== 'string')) {
      throw new Error('google_vertex_models_response_invalid')
    }
    for (const item of data.publisherModels) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const model = item as Record<string, unknown>
      const name = typeof model.name === 'string' ? model.name.replace(/^publishers\/google\/models\//, '') : ''
      // Discovery presents Gemini models. Custom IDs remain available for models
      // absent from Model Garden; the catalog never gates an inference request.
      if (!name.startsWith('gemini-')) continue
      const id = `google/${name}`
      const discoveredDisplayName = typeof model.displayName === 'string' && model.displayName.trim()
        ? model.displayName.trim()
        : undefined
      models.set(id, {
        id,
        provider: 'google',
        displayName: discoveredDisplayName ?? lookupGoogleVertexDisplayName(name) ?? name,
        supportsThinking: supportsGeminiCatalogThinking(name),
        contextWindowStatus: 'unknown',
        ...(typeof model.versionId === 'string' ? { modelVersion: model.versionId } : {}),
      })
    }
    if (!data.nextPageToken) break
    if (pages.has(data.nextPageToken)) throw new Error('google_vertex_models_pagination_invalid')
    pages.add(data.nextPageToken)
    url.searchParams.set('pageToken', data.nextPageToken)
  }
  return [...models.values()]
}

/** Verify the selected publisher model without tying catalog discovery to that probe. */
export async function testGoogleVertexModel(credential: string, baseUrl: string | undefined, model: string, options: ModelCatalogRequestOptions = {}): Promise<boolean> {
  const signal = createModelCatalogRequestSignal(options)
  if (isGoogleVertexAnthropicModel(model)) {
    const anthropicModel = stripGoogleVertexAnthropicModelPrefix(model)
    if (!anthropicModel || anthropicModel.includes('/')) return false
    const endpoint = readGoogleVertexEndpoint(baseUrl)
    const requestFetch = createGoogleVertexFetch(credential, baseUrl, resolveProviderHostFetch())
    const countUrl = `${endpoint.baseUrl.replace(/\/endpoints\/openapi$/, '')}/publishers/anthropic/models/count-tokens:rawPredict`
    const response = await requestFetch(countUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({
        anthropic_version: VERTEX_ANTHROPIC_VERSION,
        model: anthropicModel,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })
    const data = await readResponse(response, 'countTokens', credential, signal)
    if (typeof data.input_tokens !== 'number' || !Number.isFinite(data.input_tokens) || data.input_tokens < 0) {
      throw new Error('google_vertex_token_count_response_invalid')
    }
    return true
  }
  const publisherModel = model.trim().replace(/^google\//u, '')
  if (!publisherModel || publisherModel.includes('/')) return false
  const endpoint = readGoogleVertexEndpoint(baseUrl)
  const requestFetch = createGoogleVertexFetch(credential, baseUrl, resolveProviderHostFetch())
  const countUrl = `${endpoint.baseUrl.replace(/\/endpoints\/openapi$/, '')}/publishers/google/models/${encodeURIComponent(publisherModel)}:countTokens`
  const response = await requestFetch(countUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }] }),
  })
  const data = await readResponse(response, 'countTokens', credential, signal)
  if (typeof data.totalTokens !== 'number' || !Number.isFinite(data.totalTokens) || data.totalTokens < 0) throw new Error('google_vertex_token_count_response_invalid')
  return true
}
