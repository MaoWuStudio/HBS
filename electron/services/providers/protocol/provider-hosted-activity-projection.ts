// SPDX-License-Identifier: MPL-2.0
import { normalizeProviderActivities, type ProviderActivity } from '@shared/providers/providerActivity'
import { projectResponsesVisitedSources, projectResponsesWebCitations } from './provider-web-citations'
import { ResponsesHostedActivities } from '../openai-responses/hosted-activities'
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read-only compatibility for already persisted, recognized native Responses evidence. */
export function projectLegacyResponsesActivityMetadata(
  continuation: unknown,
  messageId: string,
  content: string,
): ProviderMessageMetadata | undefined {
  if (!record(continuation) || continuation.schemaVersion !== 1 || continuation.protocol !== 'openai-responses'
    || (continuation.provider !== 'openai' && continuation.provider !== 'xai' && continuation.provider !== 'deepseek')
    || !record(continuation.data) || !Array.isArray(continuation.data.outputItems)) return undefined
  const items = continuation.data.outputItems
  const activities = new ResponsesHostedActivities()
  for (const [index, item] of items.entries()) activities.observeItem(item, index, false, true)
  const projected = normalizeProviderActivities(activities.snapshots().map((activity) => ({
    ...activity,
    id: `${messageId}:legacy:${activity.id}`,
    tool: 'web_search',
    provider: continuation.provider,
    protocol: 'openai-responses',
    nativeType: 'web_search_call',
    status: activity.status === 'running' ? 'incomplete' : activity.status,
    declared: false,
    details: { outputIndex: activity.outputIndex, evidence: 'legacy_observed_activity_without_declaration',
      ...(activity.error ? { error: activity.error } : {}) },
  }))) as ProviderActivity[]
  const citations = projectResponsesWebCitations(items, content,
    continuation.provider === 'xai' || continuation.provider === 'deepseek' ? 'unicode_code_points' : 'utf16')
  const sources = projectResponsesVisitedSources(items)
  return {
    ...(projected.length ? { providerActivities: projected } : {}),
    ...(projected.some((activity) => activity.status === 'incomplete') ? { turnOutcome: {
      status: 'incomplete', reason: 'provider_hosted_activity_incomplete', retryable: false,
      message: '历史供应商搜索没有完成证据。',
    } as const } : {}),
    ...(citations.citations.length ? { providerWebCitations: citations } : {}),
    ...(sources.length ? { providerVisitedSources: sources } : {}),
  }
}
