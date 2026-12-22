// SPDX-License-Identifier: MPL-2.0
import { projectWebSources } from '@shared/runtime/readback/webSources'
import type { OpenAIResponsesHostedActivity, OpenAIResponsesProjectionEvent } from './types'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** One response only. Native IDs identify operations; repeated queries do not. */
export class ResponsesHostedActivities {
  private readonly activities = new Map<string, OpenAIResponsesHostedActivity>()

  snapshots(): readonly OpenAIResponsesHostedActivity[] {
    return [...this.activities.values()].sort((left, right) => left.outputIndex - right.outputIndex)
  }

  observeItem(value: unknown, outputIndex: number, done = false, terminal = false): OpenAIResponsesProjectionEvent[] {
    if (!record(value) || value.type !== 'web_search_call') return []
    return this.observe(value, outputIndex, done ? 'completed' : undefined, terminal ? 'terminal' : 'item')
  }

  observeLifecycle(value: Record<string, unknown>): OpenAIResponsesProjectionEvent[] {
    if (typeof value.type !== 'string' || !value.type.startsWith('response.web_search_call.')) return []
    const phase = value.type.slice('response.web_search_call.'.length)
    if (!['in_progress', 'searching', 'completed', 'failed'].includes(phase)) return []
    return this.observe({ id: value.item_id, status: phase }, Number(value.output_index), undefined, 'lifecycle')
  }

  private observe(value: Record<string, unknown>, index: number, fallbackStatus: string | undefined, source: 'lifecycle' | 'item' | 'terminal'): OpenAIResponsesProjectionEvent[] {
    const nativeId = text(value.id)
    const outputIndex = Number.isSafeInteger(index) && index >= 0 ? index : -1
    if (!nativeId && outputIndex < 0) return []
    const previous = this.snapshots().find((activity) => nativeId && activity.nativeId === nativeId)
      ?? this.snapshots().find((activity) => !activity.nativeId && activity.outputIndex === outputIndex)
    const id = previous?.id ?? nativeId ?? `response-output-${outputIndex}`
    const nextStatus = text(value.status) ?? fallbackStatus ?? previous?.rawStatus
    const rawStatus = source !== 'terminal' && previous && previous.status !== 'running'
      && nextStatus !== 'completed' && nextStatus !== 'failed' ? previous.rawStatus : nextStatus
    const status = rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : 'running'
    const evidenceStatus = source === 'lifecycle' && previous?.statusEvidence?.lifecycle === 'completed'
      && nextStatus !== 'failed' ? 'completed' : nextStatus
    const action = record(value.action) ? value.action : undefined
    const queries = Array.isArray(action?.queries)
      ? action.queries.filter((query): query is string => typeof query === 'string' && query.length > 0)
      : []
    const query = text(action?.query) ?? (queries.length ? queries.join(' · ') : previous?.query)
    const visited = action ? [
      ...(record(value.page) ? [value.page] : []),
      ...((action.type === 'open_page' || action.type === 'find_in_page') && typeof action.url === 'string' ? [{ url: action.url }] : []),
      ...(Array.isArray(action.sources) ? action.sources : []),
    ] : undefined
    const sources = visited?.length
      ? projectWebSources(visited).map((source) => ({ url: source.url, title: source.title }))
      : previous?.sources
    const error = record(value.error) ? {
      ...(text(value.error.code) ? { code: text(value.error.code) } : {}),
      ...(text(value.error.message) ? { message: text(value.error.message) } : {}),
    } : previous?.error
    const activity: OpenAIResponsesHostedActivity = {
      id,
      ...(nativeId || previous?.nativeId ? { nativeId: nativeId ?? previous?.nativeId } : {}),
      outputIndex: outputIndex >= 0 ? outputIndex : previous?.outputIndex ?? -1,
      status,
      ...(evidenceStatus ? { statusEvidence: { ...previous?.statusEvidence, [source]: evidenceStatus } } : {}),
      ...(rawStatus ? { rawStatus } : {}),
      ...(text(action?.type) || previous?.action ? { action: text(action?.type) ?? previous?.action } : {}),
      ...(query ? { query } : {}),
      ...(sources ? { sources } : {}),
      ...(error ? { error } : {}),
    }
    this.activities.set(id, activity)
    if (previous && JSON.stringify({ ...previous, statusEvidence: undefined }) === JSON.stringify({ ...activity, statusEvidence: undefined })) return []
    return [{ type: 'hosted_activity', activity }]
  }
}
