// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { getRuntimeCapabilityChainItems, collectRuntimeCapabilitySystemAttachments, type RuntimeCapabilityChainItem } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { projectWebSource, projectWebSources, type WebSource } from '@shared/runtime/readback/webSources'
import { getCanonicalToolRegistryEntry, getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import { readToolCallSourceIcons } from '@shared/runtime/readback/toolCallDisplay'
import { readCompletedToolData } from '../activity/toolResultReadback'
import { readWebCitationsForContent } from '@shared/providers/providerWebCitations'
import type { ProviderActivity } from '@shared/providers/providerActivity'
import { readMessageProviderActivities } from '../activity/providerActivityPresentation'

export interface WebToolSources {
  readonly kind: 'search' | 'fetch'
  readonly sources: readonly WebSource[]
  readonly resultCount: number
  readonly query?: string
  readonly requestedMaxResults?: number
  readonly effectiveMaxResults?: number
}

function webToolSources(name: string, data: Record<string, unknown>, query?: unknown, icons: ReadonlyMap<string, string> = new Map(), requested?: unknown): WebToolSources | undefined {
  const canonical = (getCanonicalToolRegistryEntry(name) ?? getCanonicalToolRegistryEntryByWireName(name))?.logicalName ?? name
  if (canonical !== 'web_search' && canonical !== 'web_fetch') return undefined
  // 图标走展示通道，按来源 id 和结果对齐：模型那份结果里没有它，白名单不放行。
  const icon = (sourceId: unknown) => (typeof sourceId === 'string' ? icons.get(sourceId) : undefined)
  const fetched = canonical === 'web_fetch' ? projectWebSource({ url: data.finalUrl ?? data.url, title: data.title, snippet: data.snippet, favicon: data.favicon ?? icon(data.sourceId) }) : undefined
  const searched = canonical === 'web_search' && Array.isArray(data.results)
    ? data.results.map((row) => (
        row && typeof row === 'object' && !Array.isArray(row)
          ? { ...row, favicon: (row as Record<string, unknown>).favicon ?? icon((row as Record<string, unknown>).sourceId) }
          : row
      ))
    : data.results
  const sources = canonical === 'web_search' ? projectWebSources(searched) : fetched ? [fetched] : []
  const resultCount = Number.isSafeInteger(data.resultCount) && Number(data.resultCount) >= sources.length ? Number(data.resultCount) : sources.length
  const requestedMaxResults = requested ?? data.requestedMaxResults
  const effectiveMaxResults = data.effectiveMaxResults
  return {
    kind: canonical === 'web_search' ? 'search' : 'fetch', sources, resultCount,
    ...(typeof query === 'string' && query.trim() ? { query: query.trim() } : {}),
    ...(canonical === 'web_search' && Number.isSafeInteger(requestedMaxResults) && Number(requestedMaxResults) > 0 ? { requestedMaxResults: Number(requestedMaxResults) } : {}),
    ...(canonical === 'web_search' && Number.isSafeInteger(effectiveMaxResults) && Number(effectiveMaxResults) > 0 ? { effectiveMaxResults: Number(effectiveMaxResults) } : {}),
  }
}

export function readWebToolSources(call: ToolCall): WebToolSources | undefined {
  const result = readCompletedToolData(call)
  return result
    ? webToolSources(result.toolName, result.data, call.arguments?.query, readToolCallSourceIcons(call.displayJson), call.arguments?.maxResults)
    : undefined
}

export function readRuntimeWebToolSources(item: RuntimeCapabilityChainItem): WebToolSources | undefined {
  if (!item.ok || item.status !== 'completed' || !item.outputSummary) return undefined
  return webToolSources(String(item.outputSummary.toolName ?? item.capabilityName), item.outputSummary)
}

/** Activity results are consulted sources, never evidence for an inline citation. */
export function readProviderActivitySources(activity: ProviderActivity): WebToolSources {
  const sources = projectWebSources(activity.sources)
  return { kind: 'search', sources, resultCount: sources.length, ...(activity.query ? { query: activity.query } : {}) }
}

export function readMessageWebSources(message: ChatMessage, systemItems: readonly RuntimeCapabilityChainItem[] = []): WebSource[] {
  const sources = new Map<string, WebSource>()
  for (const item of [...getRuntimeCapabilityChainItems(message), ...systemItems]) {
    for (const source of readRuntimeWebToolSources(item)?.sources ?? []) sources.set(source.id, source)
  }
  for (const call of message.toolCalls ?? []) {
    for (const source of readWebToolSources(call)?.sources ?? []) sources.set(source.id, source)
  }
  for (const activity of readMessageProviderActivities(message)) {
    for (const source of readProviderActivitySources(activity).sources) sources.set(source.id, source)
  }
  for (const citation of readWebCitationsForContent(message.meta?.providerWebCitations, message.content)?.citations ?? []) sources.set(citation.source.id, citation.source)
  return [...sources.values()]
}

/** One source collection per real user turn, attached to its last assistant message. */
export function collectTurnWebSources(messages: readonly ChatMessage[], visibleReplyIds?: ReadonlySet<string>): Map<string, WebSource[]> {
  const result = new Map<string, WebSource[]>()
  const systemAttachments = collectRuntimeCapabilitySystemAttachments(messages)
  let sources = new Map<string, WebSource>()
  let lastAssistantId: string | undefined
  const flush = () => {
    if (lastAssistantId && sources.size) result.set(lastAssistantId, [...sources.values()])
    sources = new Map()
    lastAssistantId = undefined
  }
  for (const message of messages) {
    if (message.role === 'user') flush()
    if (message.role !== 'assistant') continue
    if (message.role === 'assistant' && (!visibleReplyIds || visibleReplyIds.has(message.id))) lastAssistantId = message.id
    for (const source of readMessageWebSources(message, systemAttachments.get(message.id))) {
      const previous = sources.get(source.id)
      sources.set(source.id, previous ? { ...source, title: source.title === source.domain ? previous.title : source.title, snippet: source.snippet ?? previous.snippet, favicon: source.favicon ?? previous.favicon } : source)
    }
  }
  flush()
  return result
}
