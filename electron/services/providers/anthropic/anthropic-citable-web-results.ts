// SPDX-License-Identifier: MPL-2.0
import type Anthropic from '@anthropic-ai/sdk'
import type { HarnessModelMessage } from '@hongbaoshu/harness-core'
import { projectWebSource } from '@shared/runtime/readback/webSources'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Turn completed Host Web results into Anthropic's native, citable search-result blocks.
 * The original portable tool result remains authoritative in Core history. */
export function projectAnthropicCitableWebResult(message: Readonly<HarnessModelMessage>): Anthropic.Messages.SearchResultBlockParam[] | undefined {
  const reference = message.toolResult
  if (reference?.status !== 'completed' || reference.isError || (reference.toolName !== 'web_search' && reference.toolName !== 'web_fetch')
    || message.content.some((part) => part.type !== 'text')) return undefined
  let result: unknown
  try { result = JSON.parse(message.content.map((part) => part.type === 'text' ? part.text : '').join('')) } catch { return undefined }
  if (!isRecord(result) || result.ok !== true || result.status !== 'completed' || result.capabilityName !== reference.toolName || !isRecord(result.data)) return undefined
  const data = result.data
  if (data.status !== 'completed') return undefined
  const entries = reference.toolName === 'web_search' ? data.results
    : [{ ...data, url: data.finalUrl ?? data.url, snippet: data.excerpt }]
  if (!Array.isArray(entries) || !entries.length) return undefined
  const blocks: Anthropic.Messages.SearchResultBlockParam[] = []
  for (const entry of entries) {
    const source = projectWebSource(entry)
    if (!source?.openable || !isRecord(entry)) return undefined
    const { snippet, ...details } = entry
    blocks.push({
      type: 'search_result', source: source.url, title: source.title,
      citations: { enabled: true },
      content: [
        ...(typeof snippet === 'string' && snippet.trim() ? [{ type: 'text' as const, text: snippet }] : []),
        { type: 'text', text: JSON.stringify(details) },
      ],
    })
  }
  return blocks
}
