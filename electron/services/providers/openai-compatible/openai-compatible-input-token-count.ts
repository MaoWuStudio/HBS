// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { net } from 'electron'
import { GOOGLE_VERTEX_PROVIDER_ID, readGoogleVertexEndpoint } from '@shared/providers/googleVertex'

import type { ProviderConfig } from '../../ai/types'
import type { ProviderRequestPromptTokenCount } from '../protocol/provider-request-manifest'
import { createGoogleVertexFetch } from '../auth/google-vertex-auth'

const PROVIDER_TOKEN_COUNT_TIMEOUT_MS = 4_000

const GOOGLE_HOST = 'generativelanguage.googleapis.com'
const MOONSHOT_HOSTS = new Set(['api.moonshot.ai', 'api.moonshot.cn'])
const ZHIPU_HOSTS = new Set(['api.z.ai', 'open.bigmodel.cn'])

const SUPPORTED_REQUEST_KEYS = new Set([
  'enable_thinking',
  'extra_body',
  'frequency_penalty',
  'max_completion_tokens',
  'max_tokens',
  'messages',
  'metadata',
  'model',
  'parallel_tool_calls',
  'presence_penalty',
  'prompt_cache_key',
  'reasoning_effort',
  'response_format',
  'seed',
  'stop',
  'store',
  'stream',
  'stream_options',
  'temperature',
  'thinking',
  'thinking_budget',
  'tool_choice',
  'tools',
  'top_k',
  'top_p',
  'user',
])

const BASE64_BYTES_RE = /^[a-z0-9+/]+={0,2}$/iu
const IMAGE_DATA_URL_RE =
  /^data:(image\/(?:gif|jpeg|png|webp));base64,([a-z0-9+/]+={0,2})$/iu

export interface CountOpenAICompatibleInputTokensInput {
  readonly config: Readonly<ProviderConfig>
  readonly request: Readonly<Record<string, unknown>>
  readonly signal: AbortSignal
  readonly fetchImpl?: typeof fetch
}

type JsonPrimitive = boolean | number | string | null
type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue }

interface CountableOpenAIRequest {
  readonly model: string
  readonly messages: readonly JsonValue[]
  readonly tools?: readonly JsonValue[]
  readonly toolChoice?: JsonValue
  readonly responseFormat?: JsonValue
}

interface GeminiProjection {
  readonly model: string
  readonly request: Readonly<Record<string, JsonValue>>
}

interface PreparedInputTokenCountRequest {
  readonly url: string
  readonly body: JsonValue
  readonly headers: Readonly<Record<string, string>>
}

interface OpenAICompatibleInputTokenAccountingProfile {
  readonly provenance: ProviderRequestPromptTokenCount['provenance']
  readonly prepare: (input: Readonly<{
    config: Readonly<ProviderConfig>
    request: Readonly<CountableOpenAIRequest>
    apiKey: string
  }>) => PreparedInputTokenCountRequest | undefined
  readonly readPromptTokens: (response: unknown) => number | undefined
}

interface OfficialEndpointPolicy {
  readonly hosts: ReadonlySet<string>
  readonly defaultProvider?: string
  readonly defaultBaseUrl?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.entries(value).every(([key, entry]) => entry === undefined || keys.has(key))
}

function isJsonValue(
  value: unknown,
  activeObjects: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || depth > 100 || activeObjects.has(value)) return false
  activeObjects.add(value)
  const valid = Array.isArray(value)
    ? value.every((entry) => isJsonValue(entry, activeObjects, depth + 1))
    : Object.values(value).every((entry) => entry === undefined || isJsonValue(entry, activeObjects, depth + 1))
  activeObjects.delete(value)
  return valid
}

function normalizeModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const model = value.trim()
  return model && model.length <= 512 && !/[\0\r\n]/u.test(model) ? model : undefined
}

function readCountableRequest(
  request: Readonly<Record<string, unknown>>,
): CountableOpenAIRequest | undefined {
  if (!hasOnlyKeys(request, SUPPORTED_REQUEST_KEYS)) return undefined
  if (request.extra_body != null) {
    const extra = request.extra_body
    if (!isRecord(extra) || !hasOnlyKeys(extra, new Set(['google'])) || !isRecord(extra.google)
      || !hasOnlyKeys(extra.google, new Set(['thinking_config'])) || !isRecord(extra.google.thinking_config)
      || !hasOnlyKeys(extra.google.thinking_config, new Set(['include_thoughts', 'thinking_budget', 'thinking_level']))) return undefined
  }
  const model = normalizeModel(request.model)
  if (!model || !Array.isArray(request.messages) || request.messages.length === 0) {
    return undefined
  }
  if (!isJsonValue(request.messages)) return undefined
  const tools = request.tools ?? undefined
  if (tools !== undefined && (!Array.isArray(tools) || !isJsonValue(tools))) return undefined
  const toolChoice = request.tool_choice ?? undefined
  if (toolChoice !== undefined && !isJsonValue(toolChoice)) return undefined
  const responseFormat = request.response_format ?? undefined
  if (responseFormat !== undefined && (!isRecord(responseFormat) || !isJsonValue(responseFormat))) return undefined
  return {
    model,
    messages: request.messages,
    ...(tools === undefined ? {} : { tools }),
    ...(toolChoice === undefined ? {} : { toolChoice }),
    ...(responseFormat === undefined ? {} : { responseFormat }),
  }
}

function parseProfileEndpoint(
  config: Readonly<ProviderConfig>,
  policy: Readonly<OfficialEndpointPolicy>,
): URL | undefined {
  const configuredBaseUrl = config.baseUrl?.trim()
  const provider = config.provider.trim().toLowerCase()
  const baseUrl = configuredBaseUrl || (
    policy.defaultProvider === provider ? policy.defaultBaseUrl ?? '' : ''
  )
  if (!baseUrl) return undefined
  try {
    const url = new URL(baseUrl)
    if (
      url.protocol !== 'https:'
      || url.username
      || url.password
      || (url.port && url.port !== '443')
      || !policy.hosts.has(url.hostname.toLowerCase())
    ) {
      return undefined
    }
    return url
  } catch {
    return undefined
  }
}

function parseBase64Bytes(value: unknown): string | undefined {
  if (typeof value !== 'string' || !BASE64_BYTES_RE.test(value)) return undefined
  try {
    return Buffer.from(value, 'base64').toString('base64') === value ? value : undefined
  } catch {
    return undefined
  }
}

function parseImageDataUrl(value: unknown): Readonly<Record<string, JsonValue>> | undefined {
  if (typeof value !== 'string') return undefined
  const match = IMAGE_DATA_URL_RE.exec(value)
  if (!match) return undefined
  const data = parseBase64Bytes(match[2])
  if (!data) return undefined
  return {
    inlineData: {
      mimeType: match[1].toLowerCase(),
      data,
    },
  }
}

function parseGoogleThoughtSignature(value: unknown): string | undefined {
  if (
    !isRecord(value)
    || !hasOnlyKeys(value, new Set(['google']))
    || !isRecord(value.google)
    || !hasOnlyKeys(value.google, new Set(['thought_signature']))
  ) {
    return undefined
  }
  return parseBase64Bytes(value.google.thought_signature)
}

function projectGeminiContentParts(
  content: unknown,
  options: Readonly<{ images: boolean; nullable: boolean }>,
): JsonValue[] | undefined {
  if (content === null && options.nullable) return []
  if (typeof content === 'string') return [{ text: content }]
  if (!Array.isArray(content) || content.length === 0) return undefined
  const parts: JsonValue[] = []
  for (const part of content) {
    if (!isRecord(part) || typeof part.type !== 'string') return undefined
    if (
      part.type === 'text'
      && hasOnlyKeys(part, new Set(['text', 'type']))
      && typeof part.text === 'string'
    ) {
      parts.push({ text: part.text })
      continue
    }
    if (
      options.images
      && part.type === 'image_url'
      && hasOnlyKeys(part, new Set(['image_url', 'type']))
      && isRecord(part.image_url)
      && hasOnlyKeys(part.image_url, new Set(['detail', 'url']))
      && (part.image_url.detail == null || part.image_url.detail === 'auto' || part.image_url.detail === 'low' || part.image_url.detail === 'high')
    ) {
      const imagePart = parseImageDataUrl(part.image_url.url)
      if (!imagePart) return undefined
      parts.push(imagePart as JsonValue)
      continue
    }
    return undefined
  }
  return parts
}

function parseGeminiFunctionCalls(
  value: unknown,
  unresolvedCalls: Map<string, string>,
): JsonValue[] | undefined {
  if (value == null) return []
  if (!Array.isArray(value) || value.length === 0) return undefined
  const parts: JsonValue[] = []
  for (const call of value) {
    if (
      !isRecord(call)
      || !hasOnlyKeys(call, new Set(['extra_content', 'function', 'id', 'type']))
      || call.type !== 'function'
      || typeof call.id !== 'string'
      || !call.id
      || unresolvedCalls.has(call.id)
      || !isRecord(call.function)
      || !hasOnlyKeys(call.function, new Set(['arguments', 'name']))
      || typeof call.function.name !== 'string'
      || !call.function.name
      || typeof call.function.arguments !== 'string'
    ) {
      return undefined
    }
    let thoughtSignature: string | undefined
    if (call.extra_content != null) {
      thoughtSignature = parseGoogleThoughtSignature(call.extra_content)
      if (!thoughtSignature) return undefined
    }
    let args: unknown
    try {
      args = JSON.parse(call.function.arguments) as unknown
    } catch {
      return undefined
    }
    if (!isRecord(args) || !isJsonValue(args)) return undefined
    unresolvedCalls.set(call.id, call.function.name)
    parts.push({
      functionCall: { name: call.function.name, args },
      ...(thoughtSignature === undefined ? {} : { thoughtSignature }),
    } as JsonValue)
  }
  return parts
}

function projectGeminiTools(value: readonly JsonValue[] | undefined): JsonValue[] | undefined {
  if (value === undefined || value.length === 0) return []
  const declarations: JsonValue[] = []
  for (const tool of value) {
    if (
      !isRecord(tool)
      || !hasOnlyKeys(tool, new Set(['function', 'type']))
      || tool.type !== 'function'
      || !isRecord(tool.function)
      || !hasOnlyKeys(tool.function, new Set(['description', 'name', 'parameters', 'strict']))
      || typeof tool.function.name !== 'string'
      || !tool.function.name
      || !isRecord(tool.function.parameters)
      || !isJsonValue(tool.function.parameters)
      || (
        tool.function.description != null
        && typeof tool.function.description !== 'string'
      )
      || (
        tool.function.strict != null
        && typeof tool.function.strict !== 'boolean'
      )
    ) {
      return undefined
    }
    declarations.push({
      name: tool.function.name,
      ...(tool.function.description == null
        ? {}
        : { description: tool.function.description }),
      parametersJsonSchema: tool.function.parameters,
    } as JsonValue)
  }
  return [{ functionDeclarations: declarations }]
}

function projectGeminiToolConfig(
  value: JsonValue | undefined,
  hasTools: boolean,
): JsonValue | undefined {
  if (value === undefined) return hasTools
    ? { functionCallingConfig: { mode: 'AUTO' } }
    : undefined
  if (!hasTools) return undefined
  if (value === 'auto' || value === 'none' || value === 'required') {
    return {
      functionCallingConfig: {
        mode: value === 'auto' ? 'AUTO' : value === 'none' ? 'NONE' : 'ANY',
      },
    }
  }
  if (
    isRecord(value)
    && hasOnlyKeys(value, new Set(['function', 'type']))
    && value.type === 'function'
    && isRecord(value.function)
    && hasOnlyKeys(value.function, new Set(['name']))
    && typeof value.function.name === 'string'
    && value.function.name
  ) {
    return {
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: [value.function.name],
      },
    }
  }
  return undefined
}

function projectGeminiGenerationConfig(value: JsonValue | undefined): JsonValue | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || typeof value.type !== 'string') return undefined
  if (value.type === 'json_object' && hasOnlyKeys(value, new Set(['type']))) {
    return { responseMimeType: 'application/json' }
  }
  if (
    value.type === 'json_schema'
    && hasOnlyKeys(value, new Set(['json_schema', 'type']))
    && isRecord(value.json_schema)
    && hasOnlyKeys(value.json_schema, new Set(['description', 'name', 'schema', 'strict']))
    && typeof value.json_schema.name === 'string'
    && value.json_schema.name.length > 0
    && (value.json_schema.description == null || typeof value.json_schema.description === 'string')
    && (value.json_schema.strict == null || typeof value.json_schema.strict === 'boolean')
    && isRecord(value.json_schema.schema)
    && isJsonValue(value.json_schema.schema)
  ) {
    return {
      responseMimeType: 'application/json',
      responseJsonSchema: value.json_schema.schema,
    }
  }
  return undefined
}

function projectGeminiRequest(input: CountableOpenAIRequest): GeminiProjection | undefined {
  const systemParts: JsonValue[] = []
  const contents: JsonValue[] = []
  const unresolvedCalls = new Map<string, string>()
  let observedConversation = false

  for (const message of input.messages) {
    if (!isRecord(message) || typeof message.role !== 'string') return undefined
    const role = message.role
    if (role === 'system' || role === 'developer') {
      if (
        observedConversation
        || !hasOnlyKeys(message, new Set(['content', 'role']))
      ) {
        return undefined
      }
      const projected = projectGeminiContentParts(message.content, {
        images: false,
        nullable: false,
      })
      if (!projected) return undefined
      systemParts.push(...projected)
      continue
    }

    observedConversation = true
    if (role === 'user') {
      if (!hasOnlyKeys(message, new Set(['content', 'name', 'role']))) return undefined
      const parts = projectGeminiContentParts(message.content, {
        images: true,
        nullable: false,
      })
      if (!parts) return undefined
      contents.push({ role: 'user', parts })
      continue
    }

    if (role === 'assistant') {
      if (!hasOnlyKeys(message, new Set(['content', 'extra_content', 'name', 'reasoning', 'reasoning_content', 'refusal', 'role', 'tool_calls']))) {
        return undefined
      }
      let messageThoughtSignature: string | undefined
      if (message.extra_content != null) {
        messageThoughtSignature = parseGoogleThoughtSignature(message.extra_content)
        if (!messageThoughtSignature) return undefined
      }
      const contentParts = projectGeminiContentParts(message.content, {
        images: false,
        nullable: true,
      })
      const functionParts = parseGeminiFunctionCalls(message.tool_calls, unresolvedCalls)
      if (!contentParts || !functionParts || contentParts.length + functionParts.length === 0) {
        return undefined
      }
      const assistantParts = [...contentParts, ...functionParts]
      if (messageThoughtSignature !== undefined) {
        const targetIndex = contentParts.length > 0 ? contentParts.length - 1 : 0
        const targetPart = assistantParts[targetIndex]
        if (!isRecord(targetPart) || targetPart.thoughtSignature !== undefined) return undefined
        assistantParts[targetIndex] = {
          ...targetPart,
          thoughtSignature: messageThoughtSignature,
        } as JsonValue
      }
      contents.push({ role: 'model', parts: assistantParts })
      continue
    }

    if (role === 'tool') {
      if (
        !hasOnlyKeys(message, new Set(['content', 'role', 'tool_call_id']))
        || typeof message.tool_call_id !== 'string'
        || typeof message.content !== 'string'
      ) {
        return undefined
      }
      const name = unresolvedCalls.get(message.tool_call_id)
      if (!name) return undefined
      unresolvedCalls.delete(message.tool_call_id)
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name,
            response: { output: message.content },
          },
        }],
      })
      continue
    }

    return undefined
  }

  if (contents.length === 0 || unresolvedCalls.size > 0) return undefined
  const tools = projectGeminiTools(input.tools)
  if (!tools) return undefined
  const toolConfig = projectGeminiToolConfig(input.toolChoice, tools.length > 0)
  if (input.toolChoice !== undefined && !toolConfig) return undefined
  const generationConfig = projectGeminiGenerationConfig(input.responseFormat)
  if (input.responseFormat !== undefined && !generationConfig) return undefined
  const bareModel = input.model.startsWith('models/')
    ? input.model.slice('models/'.length)
    : input.model
  return {
    model: bareModel,
    request: {
      model: `models/${bareModel}`,
      contents,
      ...(systemParts.length === 0 ? {} : { systemInstruction: { parts: systemParts } }),
      ...(tools.length === 0 ? {} : { tools }),
      ...(toolConfig === undefined ? {} : { toolConfig }),
      ...(generationConfig === undefined ? {} : { generationConfig }),
    },
  }
}

function normalizeMoonshotMessage(value: JsonValue): JsonValue | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, new Set(['content', 'reasoning', 'reasoning_content', 'refusal', 'role']))) {
    return undefined
  }
  if (value.role !== 'system' && value.role !== 'user' && value.role !== 'assistant') return undefined
  if (value.reasoning_content != null && (value.role !== 'assistant' || typeof value.reasoning_content !== 'string')) {
    return undefined
  }
  if (typeof value.content === 'string') {
    return {
      role: value.role,
      content: value.content,
      ...(typeof value.reasoning_content === 'string' ? { reasoning_content: value.reasoning_content } : {}),
    }
  }
  if (!Array.isArray(value.content) || value.content.length === 0 || value.role !== 'user') {
    return undefined
  }
  const normalizedParts: JsonValue[] = []
  for (const part of value.content) {
    if (!isRecord(part) || typeof part.type !== 'string') return undefined
    if (part.type === 'text') {
      if (!hasOnlyKeys(part, new Set(['text', 'type'])) || typeof part.text !== 'string') return undefined
      normalizedParts.push({ type: 'text', text: part.text })
      continue
    }
    if (
      part.type === 'image_url'
      && hasOnlyKeys(part, new Set(['image_url', 'type']))
      && isRecord(part.image_url)
      && hasOnlyKeys(part.image_url, new Set(['detail', 'url']))
      && (part.image_url.detail == null || part.image_url.detail === 'auto' || part.image_url.detail === 'low' || part.image_url.detail === 'high')
      && typeof part.image_url.url === 'string'
      && Boolean(parseImageDataUrl(part.image_url.url))
    ) {
      normalizedParts.push({ type: 'image_url', image_url: { url: part.image_url.url } })
      continue
    }
    return undefined
  }
  return { role: 'user', content: normalizedParts }
}

function projectMoonshotBody(input: CountableOpenAIRequest): JsonValue | undefined {
  if ((input.tools?.length ?? 0) > 0 || input.toolChoice !== undefined || input.responseFormat !== undefined) return undefined
  const messages: JsonValue[] = []
  for (const message of input.messages) {
    const normalized = normalizeMoonshotMessage(message)
    if (!normalized) return undefined
    messages.push(normalized)
  }
  return {
    model: input.model,
    messages,
  }
}

function projectZhipuBody(input: CountableOpenAIRequest): JsonValue | undefined {
  if (input.responseFormat !== undefined) return undefined
  return {
    model: input.model,
    messages: input.messages,
    ...(input.tools === undefined || input.tools.length === 0 ? {} : { tools: input.tools }),
  }
}

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  return Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
}

async function postJson(
  url: string,
  body: JsonValue,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<unknown | undefined> {
  if (signal.aborted) throw createAbortError(signal)
  const requestAbort = new AbortController()
  const onUserAbort = () => requestAbort.abort(signal.reason)
  signal.addEventListener('abort', onUserAbort, { once: true })
  const timeout = setTimeout(() => requestAbort.abort(), PROVIDER_TOKEN_COUNT_TIMEOUT_MS)
  timeout.unref?.()
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: requestAbort.signal,
    })
    if (!response.ok) return undefined
    return await response.json() as unknown
  } catch {
    if (signal.aborted) throw createAbortError(signal)
    return undefined
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', onUserAbort)
  }
}

function safeTokenCount(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined
}

function readGoogleTokenCount(value: unknown): number | undefined {
  return isRecord(value) ? safeTokenCount(value.totalTokens) : undefined
}

function readMoonshotTokenCount(value: unknown): number | undefined {
  return isRecord(value) && isRecord(value.data)
    ? safeTokenCount(value.data.total_tokens)
    : undefined
}

function readZhipuTokenCount(value: unknown): number | undefined {
  return isRecord(value) && isRecord(value.usage)
    ? safeTokenCount(value.usage.total_tokens)
    : undefined
}

const GOOGLE_INPUT_TOKEN_ACCOUNTING_PROFILE = Object.freeze({
  provenance: 'gemini_count_tokens_v1' as const,
  prepare(input) {
    const endpoint = parseProfileEndpoint(input.config, {
      hosts: new Set([GOOGLE_HOST]),
      defaultProvider: 'google',
      defaultBaseUrl: `https://${GOOGLE_HOST}/v1beta/openai/`,
    })
    if (!endpoint) return undefined
    const projection = projectGeminiRequest(input.request)
    const bareModel = input.request.model.startsWith('models/')
      ? input.request.model.slice('models/'.length)
      : input.request.model
    if (!projection || !bareModel || projection.model !== bareModel) return undefined
    return {
      url: `https://${GOOGLE_HOST}/v1beta/models/${encodeURIComponent(bareModel)}:countTokens`,
      body: { generateContentRequest: projection.request },
      headers: { 'x-goog-api-key': input.apiKey },
    }
  },
  readPromptTokens: readGoogleTokenCount,
} satisfies OpenAICompatibleInputTokenAccountingProfile)

const VERTEX_INPUT_TOKEN_ACCOUNTING_PROFILE = Object.freeze({
  provenance: 'vertex_count_tokens_v1' as const,
  prepare(input) {
    if (input.config.provider !== GOOGLE_VERTEX_PROVIDER_ID) return undefined
    let endpoint: ReturnType<typeof readGoogleVertexEndpoint>
    try { endpoint = readGoogleVertexEndpoint(input.config.baseUrl) } catch { return undefined }
    const model = input.request.model.replace(/^google\//, '')
    if (model.includes('/')) return undefined
    const projection = projectGeminiRequest({ ...input.request, model })
    if (!projection) return undefined
    // Vertex countTokens accepts content/tools/system instructions directly;
    // model identity is in the path and generation-only toolConfig is not a field.
    // docs.cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/projects.locations.publishers.models/countTokens
    const { model: _model, toolConfig: _toolConfig, ...body } = projection.request
    return {
      url: `${endpoint.baseUrl.replace(/\/endpoints\/openapi$/, '')}/publishers/google/models/${encodeURIComponent(model)}:countTokens`,
      body, headers: {},
    }
  },
  readPromptTokens: readGoogleTokenCount,
} satisfies OpenAICompatibleInputTokenAccountingProfile)

const MOONSHOT_INPUT_TOKEN_ACCOUNTING_PROFILE = Object.freeze({
  provenance: 'moonshot_tokenizer_estimate_v1' as const,
  prepare(input) {
    const endpoint = parseProfileEndpoint(input.config, {
      hosts: MOONSHOT_HOSTS,
      defaultProvider: 'moonshotai',
      defaultBaseUrl: 'https://api.moonshot.cn/v1',
    })
    if (!endpoint) return undefined
    const body = projectMoonshotBody(input.request)
    if (body === undefined) return undefined
    return {
      url: `https://${endpoint.hostname.toLowerCase()}/v1/tokenizers/estimate-token-count`,
      body,
      headers: { authorization: `Bearer ${input.apiKey}` },
    }
  },
  readPromptTokens: readMoonshotTokenCount,
} satisfies OpenAICompatibleInputTokenAccountingProfile)

const ZHIPU_INPUT_TOKEN_ACCOUNTING_PROFILE = Object.freeze({
  provenance: 'zhipu_tokenizer_v1' as const,
  prepare(input) {
    const endpoint = parseProfileEndpoint(input.config, {
      hosts: ZHIPU_HOSTS,
      defaultProvider: 'zhipuai',
      defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    })
    if (!endpoint) return undefined
    const body = projectZhipuBody(input.request)
    if (body === undefined) return undefined
    return {
      url: `https://${endpoint.hostname.toLowerCase()}/api/paas/v4/tokenizer`,
      body,
      headers: { authorization: `Bearer ${input.apiKey}` },
    }
  },
  readPromptTokens: readZhipuTokenCount,
} satisfies OpenAICompatibleInputTokenAccountingProfile)

/**
 * Immutable built-in accounting profiles. Unknown endpoints simply select no
 * profile and retain the existing local request estimate.
 */
const BUILTIN_INPUT_TOKEN_ACCOUNTING_PROFILES = Object.freeze([
  VERTEX_INPUT_TOKEN_ACCOUNTING_PROFILE,
  GOOGLE_INPUT_TOKEN_ACCOUNTING_PROFILE,
  MOONSHOT_INPUT_TOKEN_ACCOUNTING_PROFILE,
  ZHIPU_INPUT_TOKEN_ACCOUNTING_PROFILE,
] satisfies readonly OpenAICompatibleInputTokenAccountingProfile[])

function countResult(
  promptTokens: number | undefined,
  provenance: ProviderRequestPromptTokenCount['provenance'],
): ProviderRequestPromptTokenCount | undefined {
  return promptTokens === undefined
    ? undefined
    : Object.freeze({
        source: 'provider_count_api' as const,
        promptTokens,
        provenance,
      })
}

const hostFetch: typeof fetch = (input, init) => net.fetch(input instanceof URL ? input.href : input, init)
type CounterCache = Map<string, WeakRef<typeof fetch>>
const vertexCounters = new WeakMap<typeof fetch, CounterCache>()
const activeCounters = new WeakMap<Readonly<ProviderConfig>, typeof fetch>()
const expiredCounters = new FinalizationRegistry<{ cache: CounterCache; key: string }>(
  ({ cache, key }) => { if (!cache.get(key)?.deref()) cache.delete(key) },
)

function vertexCounterFetch(config: Readonly<ProviderConfig>, credential: string, transport: typeof fetch) {
  const endpoint = readGoogleVertexEndpoint(config.baseUrl).baseUrl
  const key = createHash('sha256').update(JSON.stringify([endpoint, credential])).digest('hex')
  const counters = vertexCounters.get(transport) ?? new Map<string, WeakRef<typeof fetch>>()
  let authenticated = counters.get(key)?.deref()
  if (!authenticated) {
    authenticated = createGoogleVertexFetch(credential, endpoint, transport)
    counters.set(key, new WeakRef(authenticated))
    vertexCounters.set(transport, counters)
    expiredCounters.register(authenticated, { cache: counters, key })
  }
  // Keep the selected account hot while its config exists, without retaining retired secrets.
  activeCounters.set(config, authenticated)
  return authenticated
}

/**
 * Uses an official Provider tokenizer only when the exact normalized
 * OpenAI-compatible input can be covered by that tokenizer request. Provider
 * failures are diagnostic-only and fall back to local estimation; caller
 * cancellation remains authoritative and is rethrown.
 */
export async function countOpenAICompatibleInputTokens(
  input: CountOpenAICompatibleInputTokensInput,
): Promise<ProviderRequestPromptTokenCount | undefined> {
  if (input.signal.aborted) throw createAbortError(input.signal)
  const request = readCountableRequest(input.request)
  if (!request) return undefined
  const apiKey = (input.config.authToken || input.config.apiKey)?.trim()
  if (!apiKey) return undefined
  let selectedProfile: OpenAICompatibleInputTokenAccountingProfile | undefined
  let selectedRequest: PreparedInputTokenCountRequest | undefined
  for (const profile of BUILTIN_INPUT_TOKEN_ACCOUNTING_PROFILES) {
    if (input.config.provider === GOOGLE_VERTEX_PROVIDER_ID && profile !== VERTEX_INPUT_TOKEN_ACCOUNTING_PROFILE) continue
    const prepared = profile.prepare({ config: input.config, request, apiKey })
    if (!prepared) continue
    selectedProfile = profile
    selectedRequest = prepared
    break
  }
  if (!selectedProfile || !selectedRequest) return undefined
  let fetchImpl = input.fetchImpl ?? hostFetch
  if (selectedProfile === VERTEX_INPUT_TOKEN_ACCOUNTING_PROFILE) {
    try { fetchImpl = vertexCounterFetch(input.config, apiKey, fetchImpl) } catch { return undefined }
  }
  const response = await postJson(
    selectedRequest.url,
    selectedRequest.body,
    selectedRequest.headers,
    input.signal,
    fetchImpl,
  )
  return countResult(
    selectedProfile.readPromptTokens(response),
    selectedProfile.provenance,
  )
}
