// SPDX-License-Identifier: MPL-2.0
import {
  type HarnessHostedToolDescriptor,
  type HarnessModelEvent,
  type HarnessProviderActivity,
} from '@hongbaoshu/harness-core'
import { hasDeepSeekServerToolUsage } from '@shared/providers/capabilities/deepseek'
import { DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'

import { projectDeepSeekVisitedSources } from '../protocol/provider-web-citations'

type ActivityEvent = Extract<HarnessModelEvent, { type: 'provider_activity' }>

export interface DeepSeekHostedSearchToolWire {
  readonly type: 'deepseek_web_search'
  readonly name: 'deepseek_web_search'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function projectDeepSeekHostedSearch(
  tools: readonly HarnessHostedToolDescriptor[],
  clientToolNames: readonly string[],
  provider: string,
): readonly Readonly<DeepSeekHostedSearchToolWire>[] {
  if (tools.length === 0) return []
  if (provider.trim().toLowerCase() !== 'deepseek') {
    throw new Error('DeepSeek hosted search does not belong to the configured Provider route.')
  }
  if (
    tools.length !== 1
    || tools[0]?.profileId !== DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID
    || tools[0].capability !== 'web.search'
  ) {
    throw new Error('The DeepSeek hosted tool profile is not supported by this adapter.')
  }
  if (clientToolNames.includes('deepseek_web_search') || clientToolNames.includes('web_search')) {
    throw new Error('DeepSeek hosted search conflicts with a client tool of the same name.')
  }
  const options = tools[0].options ?? {}
  if (Object.keys(options).length > 0) {
    throw new Error(`Unsupported DeepSeek hosted web-search option: ${Object.keys(options)[0]}.`)
  }
  return Object.freeze([
    Object.freeze({
      type: 'deepseek_web_search' as const,
      name: 'deepseek_web_search' as const,
    }),
  ])
}

/**
 * Tracks DeepSeek server-side web search (`deepseek_web_search`) progress,
 * `server_tool_calls`, and `annotations` across streaming and non-streaming responses.
 */
export class DeepSeekHostedSearchObserver {
  private readonly queries: string[] = []
  private readonly querySet = new Set<string>()
  private serverToolCalls: unknown[] = []
  private annotations: unknown[] = []
  private started = false
  private current: HarnessProviderActivity | undefined

  constructor(
    private readonly provider: string,
    private readonly declared: boolean,
  ) {}

  get hasActivity(): boolean {
    return this.current !== undefined
  }

  get snapshots(): readonly HarnessProviderActivity[] {
    return this.current ? [this.current] : []
  }

  get observedAnnotations(): readonly unknown[] {
    return this.annotations
  }

  get observedServerToolCalls(): readonly unknown[] {
    return this.serverToolCalls
  }

  private recordQueriesFromValue(value: unknown): boolean {
    if (!isRecord(value)) return false
    let changed = false
    const action = isRecord(value.action) ? value.action : value
    const rawQueries = Array.isArray(action.queries)
      ? action.queries
      : typeof action.query === 'string'
        ? [action.query]
        : []
    for (const query of rawQueries) {
      if (typeof query === 'string' && query.trim() && !this.querySet.has(query)) {
        this.querySet.add(query)
        this.queries.push(query)
        changed = true
      }
    }
    return changed
  }

  private buildActivity(status: HarnessProviderActivity['status']): HarnessProviderActivity {
    const sources = projectDeepSeekVisitedSources(this.serverToolCalls, this.annotations)
    return Object.freeze({
      id: 'deepseek_web_search',
      tool: 'web_search',
      provider: this.provider,
      protocol: 'openai-compatible-chat-completions',
      status,
      declared: this.declared,
      nativeType: 'deepseek_web_search',
      ...(this.queries[0] ? { query: this.queries[0] } : {}),
      ...(sources.length > 0 ? { sources } : {}),
    })
  }

  observePayload(payload: unknown, streaming: boolean): ActivityEvent[] {
    if (!isRecord(payload)) return []
    const choices = Array.isArray(payload.choices) ? payload.choices : []
    const choice = choices.find((entry, offset) => isRecord(entry)
      && (entry.index === undefined ? offset : entry.index) === 0)
    let changed = !this.started && hasDeepSeekServerToolUsage(payload.usage)
    if (changed) this.started = true
    if (isRecord(choice) && isRecord(choice.server_tool_event)) {
      if (!this.started) {
        this.started = true
        changed = true
      }
      if (this.recordQueriesFromValue(choice.server_tool_event)) {
        changed = true
      }
      if (isRecord(choice.server_tool_event.call) && this.recordQueriesFromValue(choice.server_tool_event.call)) {
        changed = true
      }
    }

    const message = isRecord(choice) ? (streaming ? choice.delta : choice.message) : undefined
    if (isRecord(message)) {
      if (Array.isArray(message.server_tool_calls) && message.server_tool_calls.length > 0) {
        this.started = true
        this.serverToolCalls = [...message.server_tool_calls]
        changed = true
        for (const step of message.server_tool_calls) {
          if (!isRecord(step) || !Array.isArray(step.calls)) continue
          for (const call of step.calls) {
            this.recordQueriesFromValue(call)
          }
        }
      }
      if (Array.isArray(message.annotations) && message.annotations.length > 0) {
        this.annotations = [...message.annotations]
        if (this.started || this.declared) {
          this.started = true
          changed = true
        }
      }
    }

    if (!changed || !this.started) return []
    const next = this.buildActivity('running')
    this.current = next
    return [Object.freeze({ type: 'provider_activity' as const, activity: next })]
  }

  finish(status: 'completed' | 'failed'): ActivityEvent[] {
    if (!this.started) return []
    const next = this.buildActivity(status)
    this.current = next
    return [Object.freeze({ type: 'provider_activity' as const, activity: next })]
  }
}
