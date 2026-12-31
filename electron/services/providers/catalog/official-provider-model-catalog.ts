// SPDX-License-Identifier: MPL-2.0
import { isOfficialMiniMaxEndpoint } from '@shared/providers/capabilities/minimax'
import { subscriptionRoute } from '@shared/providers/subscriptionPresets'
import { resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import type { ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import { isOfficialQwenHost } from '@shared/providers/openaiProtocol'
import { resolveReasoningCapability, type ModelReasoningCapability } from '@shared/runtime/reasoningRuntime'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { OpenAIInferenceClient, readOpenAIBufferedInference } from '../protocol/openai-inference-client'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

// https://developers.openai.com/api/reference/resources/models/methods/list
// The SDK's ModelsPage loses the cursor. Read the wire page and keep the server's
// default order and page size throughout, even when a page contains only media.
export async function fetchOpenAIModelRecords(client: OpenAIInferenceClient, signal?: AbortSignal) {
  const models = new Map<string, Record<string, unknown>>()
  const seen = new Set<string>()
  let after: string | undefined
  let restarted = false
  for (;;) {
    signal?.throwIfAborted()
    let payload: unknown
    try {
      payload = await readOpenAIBufferedInference(client, client.get<unknown>('/models', {
        signal, ...(after && { query: { after } }),
      }), { signal })
    } catch (error) {
      // Permissions can change between pages. Discard the entire partial catalog
      // and restart without a cursor. A failed restart leaves the saved snapshot intact.
      if (!after || restarted || !(error instanceof OpenAIInferenceClient.APIError)
        || error.status !== 400 || (error.param && error.param !== 'after')) throw error
      restarted = true
      after = undefined
      seen.clear()
      models.clear()
      continue
    }
    const page = record(payload)
    if (!page || !Array.isArray(page.data) || (page.has_more !== undefined && typeof page.has_more !== 'boolean')) {
      throw new Error('Invalid OpenAI models page.')
    }
    for (const item of page.data) {
      const model = record(item)
      if (model && typeof model.id === 'string' && model.id.trim()) models.set(model.id.trim(), model)
    }
    if (!page.has_more) return [...models.values()]
    const next = page.last_id
    if (typeof next !== 'string' || !next.trim() || seen.has(next) || !page.data.length) {
      throw new Error('Invalid or repeated OpenAI models cursor.')
    }
    seen.add(next)
    after = next
  }
}

/** Validate calendar dates supplied by the provider. Never infer a date from a model ID. */
export function parseModelShutdownDate(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : undefined
}

/** Keep only first-party evidence consumed by selection and the Messages adapter. */
export function readClaudeModelMetadata(raw: Record<string, unknown>, model: string, levels?: ModelReasoningCapability) {
  const lifecycle = raw.lifecycle
  const hasRetirement = lifecycle === 'deprecated' || lifecycle === 'retired'
  const scheduled = raw.retires_at
  const time = hasRetirement && typeof scheduled === 'string' && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(scheduled)
    && parseModelShutdownDate(scheduled.slice(0, 10))
    ? Date.parse(scheduled) : NaN
  const capabilities = record(raw.capabilities)
  const supported = (value: unknown) => {
    const flag = record(value)?.supported
    return typeof flag === 'boolean' ? flag : undefined
  }
  const webSearch = supported(record(capabilities?.server_tools)?.web_search)
  const asyncTools = supported(capabilities?.async_tools)
  const thinking = record(capabilities?.thinking)
  const types = record(thinking?.types)
  const disabled = supported(types?.disabled)
  const between = supported(types?.between_tools)
  const offMode = disabled === true ? 'disabled' : between === true ? 'between_tools'
    : disabled === false && between === false ? 'unsupported' : undefined
  const thinkingType = supported(types?.adaptive) === true ? 'adaptive'
    : supported(types?.enabled) === true ? 'enabled' : undefined
  const effort = supported(capabilities?.effort)
  const reasoning: ModelReasoningCapability | undefined = levels || offMode || thinkingType || effort !== undefined ? {
    ...levels,
    source: 'provider_metadata',
    supportedTiers: levels?.supportedTiers ?? resolveReasoningCapability({ apiProvider: 'anthropic', model }).supportedTiers,
    ...(offMode && { anthropicOffMode: offMode }),
    ...(thinkingType && { anthropicThinkingType: thinkingType }),
    ...(effort === false && thinking?.supported !== false && { anthropicEffort: false }),
  } : undefined
  return {
    ...(lifecycle === 'active' || hasRetirement ? { lifecycle } : {}),
    ...(Number.isFinite(time) && { shutdownDate: new Date(time).toISOString().slice(0, 10) }),
    ...(webSearch !== undefined || asyncTools !== undefined ? { anthropicTools: { webSearch, asyncTools } } : {}),
    ...(reasoning && { reasoningCapability: reasoning }),
  } satisfies Partial<ProviderCatalogModel>
}

type XaiModel = Record<string, unknown> & { id: string }

/** Use the language list for membership. /models also contains non-chat products. */
export async function fetchXaiModelRecords(baseUrl: string, init: RequestInit, transport: typeof fetch, officialKey: boolean) {
  async function list(path: 'models' | 'language-models') {
    const response = await transport(`${baseUrl}/${path}`, init)
    if (!response.ok) throw new Error(`xAI API ${response.status}`)
    const payload = record(await response.json())
    const rows: unknown = path === 'models' ? payload?.data : payload?.models
    if (!Array.isArray(rows)) throw new Error('Invalid xAI models response.')
    const models: XaiModel[] = []
    for (const row of rows) {
      const raw = record(row)
      if (typeof raw?.id === 'string' && raw.id.trim()) models.push({ ...raw, id: raw.id.trim() })
    }
    if (rows.length && !models.length) throw new Error('Invalid xAI model entries.')
    return models
  }
  if (!officialKey) return list('models')
  const models = (await list('language-models')).filter(model => {
    const outputs = model.output_modalities
    return !Array.isArray(outputs) || !outputs.length
      || outputs.some(value => typeof value === 'string' && value.trim().toLowerCase() === 'text')
  })
  // Only the general catalog documents context_length. Never merge by alias.
  if (models.some(model => model.context_length == null)) {
    try {
      const general = new Map((await list('models')).map(model => [model.id, model]))
      for (const model of models) {
        const extra = general.get(model.id)
        if (!extra) continue
        model.context_length ??= extra.context_length
        const caps = record(model.capabilities)
        const efforts = record(extra.capabilities)?.reasoning_effort
        if (caps?.reasoning_effort == null && Array.isArray(efforts)) {
          model.capabilities = { ...caps, reasoning_effort: efforts }
        }
        model.aliases ??= extra.aliases
      }
    } catch {
      init.signal?.throwIfAborted()
      console.warn('[ModelFetcher] xAI context metadata unavailable; keeping the language catalog.')
    }
  }
  return models
}

function endpoint(baseUrl: string): URL | undefined {
  try { return new URL(baseUrl) } catch { return undefined }
}

/** Only the standard first-party route has a provider-specific discovery contract. */
export function isBailianCatalogRoute(baseUrl: string): boolean {
  const url = endpoint(baseUrl)
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return false
  return isOfficialQwenHost(url.hostname) && ['/compatible-mode/v1', '/api/v1'].includes(url.pathname.replace(/\/+$/u, ''))
}

function bailianCatalogUrl(baseUrl: string): URL {
  const url = new URL(baseUrl)
  if (url.hostname === 'dashscope.aliyuncs.com') {
    throw new Error('Bailian model discovery requires your Workspace ID. Set the service address to https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1. The existing inference address remains usable.')
  }
  // Virginia alone publishes a shared catalog host for workspace inference.
  if (url.hostname.endsWith('.us-east-1.maas.aliyuncs.com')) url.hostname = 'dashscope-us.aliyuncs.com'
  url.pathname = '/api/v1/models'
  url.search = ''
  url.hash = ''
  url.searchParams.append('providers', 'qwen')
  url.searchParams.append('providers', 'qwen-domain-model')
  url.searchParams.append('inference_providers', 'aliyun-bailian')
  url.searchParams.append('inference_providers', 'alibaba-cloud-modelstudio')
  url.searchParams.set('capabilities', 'TG')
  url.searchParams.set('page_size', '100')
  return url
}

/** https://help.aliyun.com/zh/model-studio/list-models */
export async function fetchBailianModelRecords(apiKey: string, baseUrl: string, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  const requestFetch = resolveProviderHostFetch()
  const url = bailianCatalogUrl(baseUrl)
  const models = new Map<string, Record<string, unknown>>()
  const pages = new Set<string>()
  let count = 0
  for (let page = 1; ; page += 1) {
    url.searchParams.set('page_no', String(page))
    signal?.throwIfAborted()
    const response = await requestFetch(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` }, signal })
    const payload = record(await response.json().catch(() => undefined))
    signal?.throwIfAborted()
    if (!response.ok || payload?.success === false) {
      const detail = [payload?.code, payload?.message].filter((value): value is string => typeof value === 'string' && Boolean(value.trim())).join(': ')
      throw new Error(`Bailian models API ${response.status}${detail ? `: ${detail}` : ''}`)
    }
    const output = record(payload?.output)
    if (!Array.isArray(output?.models)
      || typeof output.total !== 'number' || !Number.isSafeInteger(output.total) || output.total < 0) {
      throw new Error('Invalid Bailian models response.')
    }
    if (output.page_no !== undefined && output.page_no !== page) throw new Error('Bailian models pagination did not advance.')
    const rows = output.models
    const fingerprint = JSON.stringify(rows.map((item) => record(item)?.model))
    if (rows.length && pages.has(fingerprint)) throw new Error('Bailian models pagination did not advance.')
    pages.add(fingerprint)
    count += rows.length
    for (const item of rows) {
      const raw = record(item)
      if (!raw || typeof raw.model !== 'string' || !raw.model.trim()) continue
      // Keep the scope explicit even if a server fails to apply its query filters.
      if (typeof raw.provider === 'string' && !['qwen', 'qwen-domain-model'].includes(raw.provider)) continue
      if (typeof raw.inference_provider === 'string'
        && !['aliyun-bailian', 'alibaba-cloud-modelstudio'].includes(raw.inference_provider)) continue
      const modalities = record(raw.inference_metadata)
      if (Array.isArray(modalities?.response_modality) && !modalities.response_modality.includes('Text')) continue
      const inputModalities = Array.isArray(modalities?.request_modality)
        ? modalities.request_modality.filter((value): value is string => typeof value === 'string').map((value) => value.toLowerCase())
        : undefined
      models.set(raw.model.trim(), {
        ...record(raw.model_info), ...raw, id: raw.model.trim(), display_name: raw.name,
        ...(inputModalities ? { input_modalities: inputModalities } : {}),
      })
    }
    if (count >= output.total) break
    if (!rows.length) throw new Error('Bailian models pagination ended before the reported total.')
  }
  return [...models.values()]
}

/** Public first-party reference lists; these are never evidence of account access. */
export function officialReferenceModels(provider: string, baseUrl: string): ProviderCatalogModel[] | undefined {
  const url = endpoint(baseUrl)
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return undefined
  const pathname = url.pathname.replace(/\/+$/, '')
  const plan = subscriptionRoute(provider, baseUrl)
  if (plan) {
    return plan.models.map(id => {
      const policy = resolveCompatibleModelPolicy({ provider, baseUrl }, id)
      const kimi = plan.id === 'kimi_code'
      const contextWindow = kimi ? id === 'k3-256k' ? 262_144 : 1_048_576 : policy.limits?.context
      return {
        id, provider, displayName: id, supportsThinking: !!policy.reasoning,
        ...(contextWindow && { contextWindow, contextWindowSource: 'provider_catalog' as const, contextWindowStatus: 'known' as const }),
        ...(kimi ? { inputModalities: id === 'k3-256k' ? ['text', 'image'] : ['text', 'image', 'video'] }
          : policy.vision ? { inputModalities: ['text', 'image'] } : {}),
        catalogSource: 'official_reference', catalogSourceUrl: plan.docs, catalogReviewedAt: '2026-12-29',
      }
    })
  }
  if (provider === 'zhipuai'
    && ((url.hostname === 'open.bigmodel.cn' && (pathname === '/api/paas/v4' || pathname === '/api/v1'))
      || (url.hostname === 'api.z.ai' && pathname === '/api/paas/v4'))) {
    return [
      { id: 'glm-5.4', displayName: 'GLM-5.4', inputModalities: ['text', 'image', 'video', 'pdf'] },
      { id: 'glm-5.3', displayName: 'GLM-5.3', inputModalities: ['text'] },
      { id: 'glm-5.3-flash', displayName: 'GLM-5.3-Flash', inputModalities: ['text', 'image', 'video', 'pdf'] },
      { id: 'glm-5.3-flashx', displayName: 'GLM-5.3-FlashX', inputModalities: ['text', 'image', 'video', 'pdf'] },
    ].map((model) => ({ ...model, provider, supportsThinking: true, contextWindow: 1_000_000, maxOutputTokens: 131_072,
      contextWindowSource: 'provider_catalog', contextWindowStatus: 'known',
      catalogSource: 'official_reference', catalogSourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', catalogReviewedAt: '2026-12-14',
    }))
  }
  if (provider === 'minimax' && isOfficialMiniMaxEndpoint(baseUrl)) {
    return [
      { id: 'MiniMax-M4', displayName: 'MiniMax M4', maxOutputTokens: 262_144 },
      { id: 'MiniMax-M4-Highspeed', displayName: 'MiniMax M4 Highspeed', maxOutputTokens: 262_144 },
      { id: 'MiniMax-M3.1-Flash', displayName: 'MiniMax M3.1 Flash', maxOutputTokens: 524_288 },
      { id: 'MiniMax-M3', displayName: 'MiniMax M3', maxOutputTokens: 524_288 },
    ].map((model) => ({ ...model, provider, supportsThinking: true, inputModalities: ['text', 'image', 'video'], contextWindow: 1_000_000,
      contextWindowSource: 'provider_catalog', contextWindowStatus: 'known',
      catalogSource: 'official_reference', catalogSourceUrl: 'https://platform.minimax.io/docs/api-reference/text-anthropic-api', catalogReviewedAt: '2026-12-14',
    }))
  }
  return undefined
}
