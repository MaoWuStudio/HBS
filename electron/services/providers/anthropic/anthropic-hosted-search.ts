// SPDX-License-Identifier: MPL-2.0
import type Anthropic from '@anthropic-ai/sdk'
import {
  isJsonObject,
  type HarnessHostedToolDescriptor,
  type HarnessModelEvent,
  type HarnessProviderActivity,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { ANTHROPIC_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { projectWebSource } from '@shared/runtime/readback/webSources'

type AnthropicWebSearchToolParam =
  | Anthropic.Messages.WebSearchTool20250305
  | Anthropic.Messages.WebSearchTool20260209
  | Anthropic.Messages.WebSearchTool20260318

const SUPPORTED_WEB_SEARCH_CALLERS = [
  'direct',
  'code_execution_20250825',
  'code_execution_20260120',
  'code_execution_20260521',
] as const

const SUPPORTED_WEB_SEARCH_VERSIONS = [
  'web_search_20250305',
  'web_search_20260209',
  'web_search_20260318',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Basic search stays independently versioned: dynamic filtering also enables server code execution. */
export function projectAnthropicHostedSearch(
  tools: readonly HarnessHostedToolDescriptor[],
  clientToolNames: readonly string[],
  provider: string,
): AnthropicWebSearchToolParam[] {
  if (tools.length === 0) return []
  const normalizedProvider = provider.trim().toLowerCase()
  if (normalizedProvider !== 'anthropic' && normalizedProvider !== GOOGLE_VERTEX_PROVIDER_ID) {
    throw new Error('Anthropic hosted search does not belong to the configured Provider route.')
  }
  if (tools.length !== 1 || tools[0]?.profileId !== ANTHROPIC_HOSTED_WEB_SEARCH_PROFILE_ID
    || tools[0].capability !== 'web.search') {
    throw new Error('The Anthropic hosted tool profile is not supported by this adapter.')
  }
  if (clientToolNames.includes('web_search')) {
    throw new Error('Anthropic hosted web_search conflicts with a client tool of the same name.')
  }
  const { tool_version: rawToolVersion, ...options } = tools[0].options ?? {}
  const toolVersion = rawToolVersion === undefined
    ? 'web_search_20250305'
    : typeof rawToolVersion === 'string' && (SUPPORTED_WEB_SEARCH_VERSIONS as readonly string[]).includes(rawToolVersion)
      ? rawToolVersion as (typeof SUPPORTED_WEB_SEARCH_VERSIONS)[number]
      : undefined
  if (!toolVersion) {
    throw new Error('Anthropic web-search tool_version is not supported.')
  }
  if (normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID && toolVersion !== 'web_search_20250305') {
    throw new Error('Vertex AI Anthropic hosted web search supports web_search_20250305 only.')
  }
  const supported = [
    'max_uses', 'allowed_domains', 'blocked_domains', 'user_location',
    'allowed_callers', 'cache_control', 'defer_loading', 'strict',
    ...(toolVersion === 'web_search_20260318' ? ['response_inclusion'] : []),
  ]
  for (const key of Object.keys(options)) {
    if (!supported.includes(key)) throw new Error(`Unsupported Anthropic web-search option: ${key}.`)
  }
  if (options.max_uses !== undefined && (typeof options.max_uses !== 'number'
    || !Number.isSafeInteger(options.max_uses) || options.max_uses < 1)) {
    throw new Error('Anthropic web-search max_uses must be a positive integer.')
  }
  for (const key of ['allowed_domains', 'blocked_domains'] as const) {
    const value = options[key]
    if (value !== undefined && value !== null && (!Array.isArray(value) || value.some((domain) => typeof domain !== 'string'))) {
      throw new Error(`Anthropic web-search ${key} must be a list of domains.`)
    }
  }
  if (options.allowed_domains != null && options.blocked_domains != null) {
    throw new Error('Anthropic web search accepts allowed_domains or blocked_domains, not both.')
  }
  if (options.allowed_callers !== undefined && (!Array.isArray(options.allowed_callers)
    || options.allowed_callers.some((caller) => !(SUPPORTED_WEB_SEARCH_CALLERS as readonly string[]).includes(String(caller))))) {
    throw new Error('Anthropic web-search allowed_callers contains an unsupported caller.')
  }
  if (options.response_inclusion !== undefined && options.response_inclusion !== 'full' && options.response_inclusion !== 'excluded') {
    throw new Error('Anthropic web-search response_inclusion must be "full" or "excluded".')
  }
  if (options.user_location != null) {
    const location = options.user_location
    if (!isJsonObject(location) || location.type !== 'approximate'
      || Object.entries(location).some(([key, value]) => !['type', 'city', 'region', 'country', 'timezone'].includes(key)
        || (value !== null && typeof value !== 'string'))) {
      throw new Error('Anthropic web-search user_location must be an approximate location.')
    }
  }
  for (const key of ['defer_loading', 'strict'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') throw new Error(`Anthropic web-search ${key} must be boolean.`)
  }
  if (options.cache_control != null) {
    const cache = options.cache_control
    if (!isJsonObject(cache) || cache.type !== 'ephemeral'
      || (cache.ttl !== undefined && cache.ttl !== '5m' && cache.ttl !== '1h')
      || Object.keys(cache).some((key) => !['type', 'ttl'].includes(key))) {
      throw new Error('Anthropic web-search cache_control must be an ephemeral cache setting.')
    }
  }
  return [{
    ...options,
    type: toolVersion,
    name: 'web_search',
  } as AnthropicWebSearchToolParam]
}

type ActivityEvent = Extract<HarnessModelEvent, { type: 'provider_activity' }>

/** One sampling observation. Native continuations retain blocks separately, including encrypted fields. */
export class AnthropicHostedSearchObserver {
  private readonly activities = new Map<string, HarnessProviderActivity>()
  private readonly streamingInputs = new Map<number, { nativeId: string; json: string }>()
  private responseId: string | undefined

  private readonly provider: string

  constructor(
    private readonly requestIdentity: string,
    private readonly declared: boolean,
    previous: readonly JsonObject[] = [],
    provider = 'anthropic',
  ) {
    this.provider = provider.trim().toLowerCase() || 'anthropic'
    // Only unfinished activities cross requests. The exact opaque content remains
    // in the provider continuation, while this small projection carries identity.
    for (const value of previous) {
      if (typeof value.nativeId !== 'string') continue
      if (value.status !== 'waiting_for_continuation') {
        this.activities.delete(value.nativeId)
        continue
      }
      if (typeof value.id !== 'string' || typeof value.tool !== 'string') continue
      this.activities.set(value.nativeId, {
        id: value.id,
        nativeId: value.nativeId,
        tool: value.tool,
        provider: this.provider,
        protocol: 'anthropic-messages',
        status: 'waiting_for_continuation',
        declared: value.declared === true,
        ...(typeof value.responseId === 'string' ? { responseId: value.responseId } : {}),
        ...(typeof value.query === 'string' ? { query: value.query } : {}),
        nativeType: 'server_tool_use',
      })
    }
  }

  observe(event: unknown): readonly ActivityEvent[] {
    if (!isRecord(event)) return []
    if (event.type === 'message_start' && isRecord(event.message) && typeof event.message.id === 'string') {
      this.responseId = event.message.id
    }
    if (event.type === 'content_block_start' && isRecord(event.content_block)) {
      const block = event.content_block
      if (block.type === 'server_tool_use' && typeof block.id === 'string' && typeof event.index === 'number') {
        this.streamingInputs.set(event.index, { nativeId: block.id, json: '' })
      }
      return this.observeBlock(block)
    }
    if (event.type === 'content_block_delta' && typeof event.index === 'number' && isRecord(event.delta)
      && event.delta.type === 'input_json_delta' && typeof event.delta.partial_json === 'string') {
      const input = this.streamingInputs.get(event.index)
      if (input) {
        input.json += event.delta.partial_json
        try {
          const parsed: unknown = JSON.parse(input.json)
          const previous = this.activities.get(input.nativeId)
          if (previous && isRecord(parsed) && typeof parsed.query === 'string') {
            return this.update({ ...previous, query: parsed.query })
          }
        } catch { /* A partial JSON argument is expected until the block completes. */ }
      }
    }
    return []
  }

  setResponseId(responseId: string): void {
    this.responseId = responseId
  }

  observeBlock(block: unknown): readonly ActivityEvent[] {
    if (!isRecord(block)) return []
    if (block.type === 'server_tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      const previous = this.activities.get(block.id)
      return this.update({
        id: previous?.id ?? `${this.requestIdentity}:${this.provider}:${block.id}`,
        nativeId: block.id,
        tool: block.name,
        provider: this.provider,
        protocol: 'anthropic-messages',
        // A repeated final snapshot must not reopen an already completed result.
        status: previous?.status === 'completed' || previous?.status === 'failed' ? previous.status : 'running',
        declared: previous?.declared ?? (block.name === 'web_search' && this.declared),
        nativeType: 'server_tool_use',
        ...(previous?.sources ? { sources: previous.sources } : {}),
        ...(previous?.details ? { details: previous.details } : {}),
        ...(previous?.rawStatus ? { rawStatus: previous.rawStatus } : {}),
        ...(previous?.responseId || this.responseId ? { responseId: previous?.responseId ?? this.responseId } : {}),
        ...(isRecord(block.input) && typeof block.input.query === 'string'
          ? { query: block.input.query } : previous?.query === undefined ? {} : { query: previous.query }),
      })
    }
    if (block.type !== 'web_search_tool_result' || typeof block.tool_use_id !== 'string') return []
    const previous = this.activities.get(block.tool_use_id)
    const errorCode = isRecord(block.content) && block.content.type === 'web_search_tool_result_error'
      && typeof block.content.error_code === 'string' ? block.content.error_code : undefined
    const validResults = Array.isArray(block.content) && block.content.every((result) => isRecord(result)
      && result.type === 'web_search_result' && typeof result.url === 'string'
      && (result.title === undefined || result.title === null || typeof result.title === 'string')
      && (result.encrypted_content === undefined || result.encrypted_content === null || typeof result.encrypted_content === 'string'))
    const sources = validResults && Array.isArray(block.content) ? block.content.flatMap((result) => {
      if (!isRecord(result)) return []
      const source = projectWebSource(result)
      return source ? [source] : []
    }) : undefined
    const status = errorCode ? 'failed' : validResults ? 'completed' : 'incomplete'
    return this.update({
      id: previous?.id ?? `${this.requestIdentity}:${this.provider}:${block.tool_use_id}`,
      nativeId: block.tool_use_id,
      tool: 'web_search',
      provider: this.provider,
      protocol: 'anthropic-messages',
      ...previous,
      status,
      declared: previous?.declared ?? this.declared,
      nativeType: previous?.nativeType ?? 'web_search_tool_result',
      rawStatus: errorCode ?? (validResults ? 'web_search_tool_result' : 'malformed_web_search_tool_result'),
      ...(sources ? { sources } : {}),
      ...(errorCode ? { details: { errorCode } } : {}),
      ...(!previous?.responseId && this.responseId ? { responseId: this.responseId } : {}),
    })
  }

  finish(status: 'waiting_for_continuation' | 'incomplete' | 'cancelled'): readonly ActivityEvent[] {
    return [...this.activities.values()].flatMap((activity) => activity.status === 'running'
      || activity.status === 'waiting_for_continuation' ? this.update({ ...activity, status }) : [])
  }

  get snapshots(): readonly HarnessProviderActivity[] {
    return [...this.activities.values()]
  }

  private update(activity: HarnessProviderActivity): readonly ActivityEvent[] {
    const key = activity.nativeId!
    const previous = this.activities.get(key)
    if (previous && JSON.stringify(previous) === JSON.stringify(activity)) return []
    this.activities.set(key, activity)
    return [{ type: 'provider_activity', activity }]
  }
}
