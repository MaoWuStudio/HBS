// SPDX-License-Identifier: MPL-2.0
import type { HarnessFilePart } from '@hongbaoshu/harness-core'
import { isJsonObject, type HarnessModel, type HarnessModelRequest, type JsonObject } from '@hongbaoshu/harness-core'
import { isAstra63, parseAstraTurnOptions, type AstraTurnOptions } from '@shared/providers/openaiAstra'
import type { ProviderConfig } from '../../ai/types'
import { inheritProviderImageRequestPreparation } from '../assets/provider-image-request-budget'
import { readProviderContinuation, type ProviderContinuationScope } from '../protocol/provider-continuation'
import { isOfficialOpenAIAPIRoute } from './model-policy'
import { clientVideoItem, projectAstraMedia, type AstraSource } from './astra-media'
import type { OpenAIResponsesInputItem, OpenAIResponsesRequestBody } from './types'

const binding = Symbol('Astra answer sampling')
type Choice = Readonly<{ options?: AstraTurnOptions; disabled?: boolean; messageId: string; resumeFrom?: string }>
type BoundRequest = HarnessModelRequest & { [binding]?: Choice }
type Wire = OpenAIResponsesRequestBody & { model: string; input: OpenAIResponsesInputItem[] }

/** Bind the answer model only. No media access for compaction, reviewers, or child models. */
export function withAstraTurn(model: HarnessModel, messageId: string, options?: AstraTurnOptions, resumeFrom?: string, disabled?: boolean): HarnessModel {
  return {
    capabilities: model.capabilities,
    releaseTurn: model.releaseTurn?.bind(model),
    async *stream(request) {
      const bound: BoundRequest = { ...request, [binding]: { messageId, options, resumeFrom, disabled } }
      const release = inheritProviderImageRequestPreparation(request, bound)
      try { yield* model.stream(bound) } finally { release() }
    },
  }
}

export function resolveAstraTurn(request: BoundRequest, config: Readonly<ProviderConfig>, scope: ProviderContinuationScope) {
  const choice = request[binding]
  if (!choice) return
  let options = choice.options
  if (!options || options.media?.kind === 'transcript') {
    // Only a Main-admitted interrupted turn may restore a previous turn's grant.
    for (let index = request.messages.length - 1; index >= 0; index--) {
      const receipt = readProviderContinuation(request.messages[index], scope)?.astra
      if (!isJsonObject(receipt) || receipt.messageId !== choice.messageId
        || (receipt.turnId !== request.turnId && (!choice.resumeFrom || receipt.turnId !== choice.resumeFrom))) continue
      const retained = parseAstraTurnOptions(receipt.options)
      if (!options) options = retained
      else if (retained?.media?.kind === 'video' && retained.media.index === options.media?.index
        && retained.media.name === options.media.name) options = { ...options, media: retained.media }
      if (options) break
    }
  }
  if (options?.media && choice.disabled) throw new Error('此助手已停用 OpenAI 音视频读取，不能继续媒体复核。')
  if (!options) return
  if (!isOfficialOpenAIAPIRoute(config) || config.protocolAdapterId || !isAstra63(scope.modelId)
    || config.openaiProtocol === 'chat_completions') throw new Error('此选项需要官方 OpenAI Responses 和 GPT-6.3 Astra。')
  return { options, messageId: choice.messageId, turnId: request.turnId }
}

export type AstraTurn = NonNullable<ReturnType<typeof resolveAstraTurn>>

/** A tool name or pasted URL alone cannot introduce a video reference. The
 * answering model must retain the tool lease and a successful Host result. */
export function astraToolReads(request: BoundRequest, config: Readonly<ProviderConfig>, model: string) {
  const reads = new Map<string, HarnessFilePart>()
  if (!request[binding] || request[binding]?.disabled || !isAstra63(model) || !isOfficialOpenAIAPIRoute(config)
    || config.protocolAdapterId || config.openaiProtocol === 'chat_completions'
    || !request.tools.some(tool => tool.name === 'media_read')) return reads
  for (const message of request.messages.slice(request.turnStartMessageIndex ?? 0)) {
    const ref = message.toolResult
    if (message.role !== 'tool' || !ref || ref.toolName !== 'media_read' || ref.isError || ref.status !== 'completed') continue
    const file = message.content.find(part => part.type === 'file')
    if (!file) continue
    if (reads.has(ref.callId)) throw new Error('重复的媒体读取结果。')
    reads.set(ref.callId, file)
  }
  return reads
}

export async function bindAstraToolReads(wire: Wire, reads: ReadonlyMap<string, HarnessFilePart>,
  request: HarnessModelRequest, batches?: ReadonlyMap<OpenAIResponsesInputItem, number>) {
  const { prepareAstraToolSource } = await import('../../workspace/media/astra-local-source')
  const sources = new Map<string, AstraSource | { kind: 'unavailable'; reason: string }>()
  for (const [id, file] of reads) {
    request.signal.throwIfAborted()
    try {
      sources.set(id, await prepareAstraToolSource(file, request.signal))
    } catch {
      request.signal.throwIfAborted()
      sources.set(id, { kind: 'unavailable', reason: 'This media version or interval is unavailable. Reopen the file or request a shorter interval.' })
    }
  }
  const { input, seconds, videoIds } = await projectAstraMedia(wire.input, undefined, request.signal, batches, sources)
  const tools = [...wire.tools ?? []]
  if (videoIds.size) tools.push({ type: 'video_read', execution: 'client' })
  return { wire: { ...wire, input, tools }, seconds, videoIds }
}

export function applyAstraReasoning(wire: Wire, turn?: AstraTurn, toolReads = false): Wire {
  const persistent = turn?.options.persistent
  const input = wire.input.filter(item => {
    if (clientVideoItem(item)) return toolReads || turn?.options.media?.kind === 'video' || turn?.options.media?.kind === 'transcript'
    if (item.type === 'reasoning_deadline' || item.type === 'current_time_reminder' || item.type === 'clock_call'
      || item.type === 'clock_call_output') return Boolean(persistent)
    return !(persistent && item.type === 'configuration_update' && item.reasoning?.effort)
  })
  if (!persistent) return input.length === wire.input.length ? wire : { ...wire, input }
  const experimental = { persistent: { deadline: '24h' as const } }
  if (persistent === 'renew') {
    const lastDeadline = input.map(item => item.type).lastIndexOf('reasoning_deadline')
    if (lastDeadline < 0) throw new Error('当前会话没有可续期的持久推理任务。')
    const lastUser = input.map(item => 'role' in item && item.role === 'user').lastIndexOf(true)
    if (lastDeadline < lastUser) input.splice(lastUser, 0, { type: 'configuration_update', reasoning: { experimental } })
  }
  return {
    ...wire, input, reasoning: { experimental, ...(wire.reasoning?.summary ? { summary: wire.reasoning.summary } : {}) },
    tools: [...(wire.tools ?? []), { type: 'clock' }],
  }
}

export async function bindAstraMedia(wire: Wire, request: HarnessModelRequest, turn: AstraTurn, batches?: ReadonlyMap<OpenAIResponsesInputItem, number>) {
  const selection = turn.options.media
  if (!selection) return { wire, seconds: 0, videoId: undefined, turn }
  const { withAstraAttachment } = await import('../../workspace/media/astra-local-source')
  return withAstraAttachment(request.sessionId, turn.messageId, selection, request.signal, async source => {
    const { input, seconds } = await projectAstraMedia(wire.input, source, request.signal, batches)
    // Review mode must never let an ordinary file, command or transcription tool bypass clip selection.
    const { tools: _tools, tool_choice: _choice, parallel_tool_calls: _parallel, ...base } = wire
    const tools: NonNullable<Wire['tools']> = []
    if (turn.options.persistent) tools.push({ type: 'clock' })
    if (source.kind === 'video') tools.push({ type: 'video_read', execution: 'client' })
    // Freeze matched intervals for all later reads. Never re-run Whisper or persist the keyword list.
    const resolved: AstraTurn = selection.kind === 'transcript' && source.kind === 'video'
      ? { ...turn, options: { ...turn.options, media: { kind: 'video', index: selection.index, name: selection.name, intervals: source.intervals } } }
      : turn
    return { wire: { ...base, input, ...(tools.length ? { tools } : {}) }, seconds,
      videoId: source.kind === 'video' ? source.id : undefined, turn: resolved }
  })
}

export function readCacheDiagnostics(value: unknown): JsonObject | undefined {
  if (!isJsonObject(value)) return
  const result: Record<string, string | number> = {}
  if (typeof value.type === 'string' && /^[a-z_]+$/.test(value.type)) result.status = value.type
  if (typeof value.reason === 'string' && /^[a-z_]+$/.test(value.reason)) result.reason = value.reason
  for (const key of ['comparison_reusable_tokens', 'cache_missed_tokens']) {
    const tokens = value[key]
    if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0) result[key] = tokens
  }
  return Object.keys(result).length ? result : undefined
}
