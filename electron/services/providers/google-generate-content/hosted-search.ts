// SPDX-License-Identifier: MPL-2.0
import {
  type HarnessHostedToolDescriptor,
  type HarnessModelEvent,
  type HarnessProviderActivity,
} from '@hongbaoshu/harness-core'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import {
  GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID,
  GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID,
} from '@shared/providers/providerHostedTools'

import { projectGoogleVisitedSources } from '../protocol/provider-web-citations'
import type {
  GeminiGroundingChunk,
  GeminiGroundingMetadata,
  GeminiGroundingSupport,
  GeminiPart,
  GeminiTool,
} from './wire-client'

type ActivityEvent = Extract<HarnessModelEvent, { type: 'provider_activity' }>

export function projectGoogleHostedSearch(
  tools: readonly HarnessHostedToolDescriptor[],
  clientToolNames: readonly string[],
  provider: string,
): GeminiTool[] {
  if (tools.length === 0) return []
  const normalizedProvider = provider.trim().toLowerCase()
  const expectedProfileId = normalizedProvider === 'google'
    ? GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID
    : normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID
      ? GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID
      : undefined
  if (!expectedProfileId) {
    throw new Error('Google hosted search does not belong to the configured Provider route.')
  }
  if (tools.length !== 1 || tools[0]?.profileId !== expectedProfileId || tools[0].capability !== 'web.search') {
    throw new Error('The Google hosted tool profile is not supported by this adapter.')
  }
  if (clientToolNames.includes('google_search') || clientToolNames.includes('web_search')) {
    throw new Error('Google hosted search conflicts with a client tool of the same name.')
  }
  const options = tools[0].options ?? {}
  if (Object.keys(options).length > 0) {
    throw new Error(`Unsupported Google hosted web-search option: ${Object.keys(options)[0]}.`)
  }
  return [{ googleSearch: {} }]
}

/**
 * Tracks Google Search Grounding observations during a single generation.
 * Never emits an activity before `groundingMetadata` actually arrives, so HTTP
 * 400/422 search rejections stay eligible for Host web_search fallback.
 */
export class GoogleHostedSearchObserver {
  private readonly queries: string[] = []
  private readonly querySet = new Set<string>()
  private readonly chunks: GeminiGroundingChunk[] = []
  private readonly supports: GeminiGroundingSupport[] = []
  private searchEntryPoint: Record<string, unknown> | undefined
  private readonly searchSuggestions = new Set<string>()
  private searchFailed = false
  private started = false
  private current: HarnessProviderActivity | undefined
  private hopChunkOffset = 0
  private hopChunkCount = 0
  private hopSupportStart = 0
  private hopTextByteOffset = 0

  beginContinuationHop(textByteOffset: number): void {
    this.hopChunkOffset = this.chunks.length
    this.hopChunkCount = 0
    this.hopSupportStart = this.supports.length
    this.hopTextByteOffset = Math.max(0, textByteOffset)
  }

  constructor(
    private readonly provider: string,
    private readonly declared: boolean,
    private readonly protocol = 'google-generate-content',
  ) {}

  get suggestions(): string[] {
    return [...this.searchSuggestions]
  }

  recordSearchResult(failed: boolean, results: unknown): void {
    if (failed) {
      this.searchFailed = true
      return
    }
    if (!Array.isArray(results)) return
    for (const result of results) {
      if (!result || typeof result !== 'object' || !('search_suggestions' in result)) continue
      const html = result.search_suggestions
      if (typeof html === 'string' && html.trim()) this.searchSuggestions.add(html)
    }
  }

  get hasActivity(): boolean {
    return this.current !== undefined
  }

  get snapshots(): readonly HarnessProviderActivity[] {
    return this.current ? [this.current] : []
  }

  get accumulatedGroundingMetadata(): GeminiGroundingMetadata | undefined {
    if (!this.started) return undefined
    return {
      ...(this.queries.length > 0 ? { webSearchQueries: [...this.queries] } : {}),
      ...(this.chunks.length > 0 ? { groundingChunks: [...this.chunks] } : {}),
      ...(this.supports.length > 0 ? { groundingSupports: [...this.supports] } : {}),
      ...(this.searchEntryPoint ? { searchEntryPoint: this.searchEntryPoint } : {}),
    }
  }

  private buildActivity(status: HarnessProviderActivity['status']): HarnessProviderActivity {
    const metadata = this.accumulatedGroundingMetadata
    const sources = metadata ? projectGoogleVisitedSources(metadata) : []
    return Object.freeze({
      id: 'google_search',
      tool: 'web_search',
      provider: this.provider,
      protocol: this.protocol,
      status,
      declared: this.declared,
      nativeType: 'google_search',
      ...(this.queries[0] ? { query: this.queries[0] } : {}),
      ...(sources.length > 0 ? { sources } : {}),
    })
  }

  observeServerToolPart(part: GeminiPart): ActivityEvent[] {
    const call = part.toolCall
    const response = part.toolResponse
    const isGoogleSearchCall = Boolean(call && typeof call.toolType === 'string' && /^GOOGLE_SEARCH(?:$|_)/iu.test(call.toolType))
    const isGoogleSearchResponse = Boolean(response && typeof response.toolType === 'string' && /^GOOGLE_SEARCH(?:$|_)/iu.test(response.toolType))
    if (!isGoogleSearchCall && !isGoogleSearchResponse) return []
    if (isGoogleSearchResponse && response?.response) {
      this.recordSearchResult(response.response.is_error === true || response.response.isError === true, [response.response])
    }

    let changed = !this.started
    this.started = true
    if (call?.args && typeof call.args === 'object' && !Array.isArray(call.args)) {
      const rawQueries = Array.isArray(call.args.queries)
        ? call.args.queries
        : typeof call.args.query === 'string'
          ? [call.args.query]
          : []
      for (const query of rawQueries) {
        if (typeof query === 'string' && query.trim() && !this.querySet.has(query)) {
          this.querySet.add(query)
          this.queries.push(query)
          changed = true
        }
      }
    }
    const next = this.buildActivity('running')
    if (!changed && JSON.stringify(next) === JSON.stringify(this.current)) return []
    this.current = next
    return [{ type: 'provider_activity', activity: next }]
  }

  observe(grounding: GeminiGroundingMetadata | undefined): ActivityEvent[] {
    if (!grounding) return []
    const hasPayload = Boolean(
      (Array.isArray(grounding.webSearchQueries) && grounding.webSearchQueries.length > 0)
      || (Array.isArray(grounding.groundingChunks) && grounding.groundingChunks.length > 0)
      || (Array.isArray(grounding.groundingSupports) && grounding.groundingSupports.length > 0)
      || grounding.searchEntryPoint,
    )
    if (!hasPayload && !this.started) return []

    let changed = !this.started
    this.started = true
    if (Array.isArray(grounding.webSearchQueries)) {
      for (const query of grounding.webSearchQueries) {
        if (typeof query === 'string' && query.trim() && !this.querySet.has(query)) {
          this.querySet.add(query)
          this.queries.push(query)
          changed = true
        }
      }
    }
    if (Array.isArray(grounding.groundingChunks) && grounding.groundingChunks.length > 0) {
      const incoming = grounding.groundingChunks
      const isCumulativeSnapshot = this.chunks.length > 0
        && incoming.length >= this.chunks.length
        && this.chunks.every((existing, idx) => JSON.stringify(existing) === JSON.stringify(incoming[idx]))
      if (isCumulativeSnapshot) {
        if (incoming.length > this.chunks.length) {
          this.chunks.push(...incoming.slice(this.chunks.length))
          changed = true
        }
      } else {
        this.chunks.push(...incoming)
        this.hopChunkCount += incoming.length
        changed = true
      }
    }
    if (Array.isArray(grounding.groundingSupports) && grounding.groundingSupports.length > 0) {
      const incoming = grounding.groundingSupports
      const isGlobalCumulativeSnapshot = this.supports.length > 0
        && incoming.length >= this.supports.length
        && this.supports.every((existing, idx) => JSON.stringify(existing) === JSON.stringify(incoming[idx]))
        && (
          this.hopTextByteOffset === 0
          || (
            incoming.length > this.supports.length
            && incoming.slice(this.supports.length).every((support) => (
              typeof support.segment?.endIndex !== 'number' || support.segment.endIndex > this.hopTextByteOffset
            ))
          )
        )
      if (isGlobalCumulativeSnapshot) {
        if (incoming.length > this.supports.length) {
          this.supports.push(...incoming.slice(this.supports.length))
          changed = true
        }
      } else {
        const allLocalChunkIndices = this.hopChunkOffset > 0
          && this.hopChunkCount > 0
          && incoming.every((support) => (
            !Array.isArray(support.groundingChunkIndices)
            || support.groundingChunkIndices.every((index: number) => index >= 0 && index < this.hopChunkCount)
          ))
        const chunkOffset = allLocalChunkIndices ? this.hopChunkOffset : 0
        const textByteOffset = this.hopTextByteOffset
        const rebased = (chunkOffset > 0 || textByteOffset > 0)
          ? incoming.map((support) => {
              const nextSegment = textByteOffset > 0 && support.segment && typeof support.segment.endIndex === 'number'
                ? {
                    ...support.segment,
                    startIndex: (typeof support.segment.startIndex === 'number' ? support.segment.startIndex : 0) + textByteOffset,
                    endIndex: support.segment.endIndex + textByteOffset,
                  }
                : support.segment
              const nextIndices = chunkOffset > 0 && Array.isArray(support.groundingChunkIndices)
                ? support.groundingChunkIndices.map((index: number) => (
                    Number.isSafeInteger(index) ? index + chunkOffset : index
                  ))
                : support.groundingChunkIndices
              return {
                ...support,
                ...(nextSegment !== undefined ? { segment: nextSegment } : {}),
                ...(nextIndices !== undefined ? { groundingChunkIndices: nextIndices } : {}),
              }
            })
          : incoming
        const hopSupports = this.supports.slice(this.hopSupportStart)
        const isHopCumulativeSnapshot = hopSupports.length > 0
          && rebased.length >= hopSupports.length
          && hopSupports.every((existing, idx) => JSON.stringify(existing) === JSON.stringify(rebased[idx]))
        if (isHopCumulativeSnapshot) {
          if (rebased.length > hopSupports.length) {
            this.supports.push(...rebased.slice(hopSupports.length))
            changed = true
          }
        } else {
          this.supports.push(...rebased)
          changed = true
        }
      }
    }
    if (grounding.searchEntryPoint) {
      this.searchEntryPoint = grounding.searchEntryPoint
      const html = grounding.searchEntryPoint.renderedContent
      if (typeof html === 'string' && html.trim()) this.searchSuggestions.add(html)
    }

    const next = this.buildActivity('running')
    if (!changed && JSON.stringify(next) === JSON.stringify(this.current)) return []
    this.current = next
    return [{ type: 'provider_activity', activity: next }]
  }

  finish(terminalStatus: 'completed' | 'incomplete' | 'cancelled'): ActivityEvent[] {
    if (!this.current || this.current.status !== 'running') return []
    const finalized = this.buildActivity(this.searchFailed && terminalStatus === 'completed' ? 'failed' : terminalStatus)
    this.current = finalized
    return [{ type: 'provider_activity', activity: finalized }]
  }
}
