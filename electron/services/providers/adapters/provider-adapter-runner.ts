// SPDX-License-Identifier: MPL-2.0
import { projectChatReasoning } from '../protocol/compatible-wire'
import { applyOpenAICompatibleToolSchemaPolicy } from '@shared/providers/openai-compatible/openai-compatible-tool-protocol'
import type { PureTransformHook } from '../../tools/programmatic/programmatic-protocol'
import { ProviderAdapterProcess } from './provider-adapter-process'
import type { ResolvedProviderAdapter } from './provider-adapter-registry'

type Body = Record<string, unknown>
const record = (value: unknown): value is Body => value !== null && typeof value === 'object' && !Array.isArray(value)

export class ProviderAdapterError extends Error {
  constructor(adapterId: string, stage: string, cause: unknown) {
    super(`协议适配器 ${adapterId}（${stage}）失败：${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'ProviderAdapterError'
  }
}

const transportHeaders = new Set(['host', 'origin', 'referer', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer',
  'transfer-encoding', 'content-length', 'content-type', 'content-encoding', 'content-location', 'expect', 'forwarded',
  'via', 'location', 'x-real-ip', 'x-client-ip', 'x-original-url', 'x-rewrite-url', 'x-http-method-override', 'x-accel-redirect',
  'openai-organization', 'openai-project', 'chatgpt-account-id', 'x-goog-user-project', 'accept', 'user-agent', 'set-cookie', 'cookie', 'cookie2'])

function extraHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined) return {}
  if (!record(raw)) throw new TypeError('extraHeaders must be a JSON object.')
  const result = new Headers()
  for (const [key, value] of Object.entries(raw)) {
    const name = key.trim().toLowerCase()
    if (transportHeaders.has(name) || /^(?:accept-|proxy-|sec-|x-forwarded-|x-original-|x-rewrite-|x-envoy-)/u.test(name)
      || /(?:^|[-_])(?:auth(?:orization)?|api[-_]?key|access[-_]?key|token|secret|credentials?|cookie)(?:$|[-_])/u.test(name)) continue
    if (typeof value !== 'string') throw new TypeError('Each extraHeaders value must be a string.')
    result.set(name, value)
  }
  return Object.fromEntries(result.entries())
}

/** Return undefined for untouched responses so the caller can preserve original SSE data/JSON bytes. */
function projectReasoning(
  value: unknown,
  slot: 'delta' | 'message',
  field: string | undefined,
  baseProtocol: ResolvedProviderAdapter['contribution']['baseProtocol'],
): Body | undefined {
  if (!field || !record(value)) return undefined
  if (baseProtocol === 'anthropic-messages') {
    if (field === 'thinking') return undefined
    if (slot === 'delta') {
      if (value.type !== 'content_block_delta' || !record(value.delta) || !Object.hasOwn(value.delta, field) || typeof value.delta[field] !== 'string') {
        return undefined
      }
      return { ...value, delta: { type: 'thinking_delta', thinking: value.delta[field] } }
    }
    if (!Array.isArray(value.content) || !Object.hasOwn(value, field) || typeof value[field] !== 'string') return undefined
    const mapped: Body = {
      ...value,
      content: [{ type: 'thinking', thinking: value[field], signature: '' }, ...value.content],
    }
    delete mapped[field]
    return mapped
  }
  return projectChatReasoning(value, slot, field)
}

/** One exchange owns one sandbox and SSE state. The Host alone supplies the endpoint and credentials. */
export function createProviderAdapterRunner(adapter: ResolvedProviderAdapter, signal?: AbortSignal) {
  const rules = adapter.contribution.declarative
  const baseProtocol = adapter.contribution.baseProtocol
  const nativeReasoningField = baseProtocol === 'anthropic-messages' ? 'thinking' : 'reasoning_content'
  const nativeRequestReasoningField = baseProtocol === 'anthropic-messages' ? 'thinking' : 'reasoning_effort'
  let guest: ProviderAdapterProcess | undefined
  let disposed = false
  let state: unknown = null
  const dispose = () => { disposed = true; guest?.dispose() }
  const invoke = (hook: PureTransformHook, input: unknown) => {
    if (adapter.scriptSource === undefined) return undefined
    guest ??= new ProviderAdapterProcess(adapter.scriptSource, signal)
    return guest.invoke(hook, input)
  }
  async function transform<T>(hook: PureTransformHook, run: () => Promise<T>): Promise<T> {
    try {
      signal?.throwIfAborted()
      if (disposed) throw new Error('Protocol adapter is closed.')
      adapter.assertCurrent()
      const result = await run()
      signal?.throwIfAborted()
      adapter.assertCurrent()
      return result
    } catch (error) {
      dispose()
      signal?.throwIfAborted()
      throw new ProviderAdapterError(adapter.id, hook, error)
    }
  }
  return {
    dispose,
    hasResponseTransform(hook: Exclude<PureTransformHook, 'transformRequest' | 'transformCatalog'>): boolean {
      const fields = rules?.reasoningFieldMap
      return (hook === 'transformSseEvent' && !!fields?.responseDeltaField && fields.responseDeltaField !== nativeReasoningField)
        || (hook === 'transformResponse' && !!fields?.responseMessageField && fields.responseMessageField !== nativeReasoningField)
        || (adapter.scriptSource !== undefined && (guest?.hasHook(hook) ?? true))
    },
    transformCatalog(json: unknown): Promise<unknown> {
      return transform('transformCatalog', async () => {
        const result = await invoke('transformCatalog', { json })
        if (result === undefined) return json
        if (!record(result)) throw new TypeError('transformCatalog must return a JSON object.')
        return result
      })
    },
    transformRequest(input: Body, stream: boolean, model: string) {
      return transform('transformRequest', async () => {
        const body: Body = { ...input, ...rules?.extraBody }
        const field = rules?.reasoningFieldMap?.requestField
        if (field && field !== nativeRequestReasoningField && Object.hasOwn(body, nativeRequestReasoningField)) {
          Object.defineProperty(body, field, { value: body[nativeRequestReasoningField], writable: true, enumerable: true, configurable: true })
          delete body[nativeRequestReasoningField]
        }
        for (const key of rules?.omitParameters ?? []) delete body[key]
        const limit = rules?.outputLimitField
        const source = Object.hasOwn(body, 'max_completion_tokens') ? 'max_completion_tokens' : 'max_tokens'
        if (limit && limit !== source && Object.hasOwn(body, source)) {
          Object.defineProperty(body, limit, { value: body[source], writable: true, enumerable: true, configurable: true })
          delete body[source]
        }
        if (rules?.toolSchemaPolicy && Array.isArray(body.tools)) body.tools = applyOpenAICompatibleToolSchemaPolicy(body.tools, rules.toolSchemaPolicy)
        const result = await invoke('transformRequest', { body, stream, model })
        if (result === undefined) return { body, extraHeaders: {} as Record<string, string> }
        if (!record(result)) throw new TypeError('transformRequest must return a JSON object.')
        if (record(result.body)) return { body: result.body, extraHeaders: extraHeaders(result.extraHeaders) }
        if (Object.hasOwn(result, 'extraHeaders')) throw new TypeError('Returning extraHeaders requires a body object.')
        return { body: result, extraHeaders: {} as Record<string, string> }
      })
    },
    transformSseEvent(event: string | undefined, data: string): Promise<readonly (Body | '[DONE]')[] | undefined> {
      return transform('transformSseEvent', async () => {
        let mapped: Body | undefined
        if (rules?.reasoningFieldMap?.responseDeltaField && data.trim() !== '[DONE]') {
          let json: unknown
          try { json = JSON.parse(data) } catch { /* A script can interpret vendor-specific non-JSON events. */ }
          mapped = projectReasoning(json, 'delta', rules.reasoningFieldMap.responseDeltaField, baseProtocol)
        }
        const result = await invoke('transformSseEvent', { ...(event === undefined ? {} : { event }), data: mapped ? JSON.stringify(mapped) : data, state })
        if (result === undefined) return mapped ? [mapped] : undefined
        if (!record(result) || (result.dataFrames !== undefined && (!Array.isArray(result.dataFrames)
          || !result.dataFrames.every(frame => frame === '[DONE]' || record(frame))))) throw new TypeError('Invalid transformSseEvent dataFrames.')
        if (Object.hasOwn(result, 'state')) state = result.state
        return (result.dataFrames ?? []) as (Body | '[DONE]')[]
      })
    },
    transformResponse(status: number, bodyText: string, json?: unknown): Promise<Body | undefined> {
      return transform('transformResponse', async () => {
        if (json === undefined && rules?.reasoningFieldMap?.responseMessageField) {
          try { json = JSON.parse(bodyText) } catch { /* Keep the original vendor text available to the script. */ }
        }
        const mapped = projectReasoning(json, 'message', rules?.reasoningFieldMap?.responseMessageField, baseProtocol)
        const result = await invoke('transformResponse', { status, bodyText: mapped ? JSON.stringify(mapped) : bodyText, json: mapped ?? json })
        if (result === undefined) return mapped
        if (!record(result)) throw new TypeError('transformResponse must return a JSON object.')
        return result
      })
    },
    transformError(status: number, bodyText: string): Promise<{ message: string; code?: string } | null> {
      return transform('transformError', async () => {
        const result = await invoke('transformError', { status, bodyText })
        if (result == null) return null
        if (!record(result) || typeof result.message !== 'string' || result.code !== undefined && typeof result.code !== 'string') throw new TypeError('Invalid transformError result.')
        return { message: result.message, ...(typeof result.code === 'string' ? { code: result.code } : {}) }
      })
    },
  }
}
