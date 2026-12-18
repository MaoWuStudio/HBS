// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '../chat/workbenchMessageProtocol'
import { normalizeProviderActivities, normalizeProviderReportedUsage, normalizeProviderTurnOutcome, type ProviderActivity } from './providerActivity'
import type { TranslationKey, TranslationParams } from '../i18n/core'
type Translator = (key: TranslationKey, params?: TranslationParams) => string
import { normalizeProviderHostedSearchAuthorizationMetadata } from './providerHostedSearchAuthorization'

export function readMessageProviderActivities(message: ChatMessage): readonly ProviderActivity[] {
  const activities = normalizeProviderActivities(message.meta?.providerActivities) ?? []
  const requestUsage = message.isComplete ? normalizeProviderReportedUsage(message.meta?.providerReportedUsage) : undefined
  const authorization = normalizeProviderHostedSearchAuthorizationMetadata(message.meta?.providerHostedSearchAuthorization)
  return activities.map((activity) => ({ ...activity,
    ...(requestUsage ? { requestUsage } : {}),
    ...(activity.declared && activity.status !== 'completed' && authorization?.compatibility === 'unknown'
      ? { details: { ...activity.details, compatibility: 'unknown' as const } } : {}),
  }))
}

export function providerActivityIsRunning(activity: ProviderActivity): boolean {
  return activity.status === 'running' || activity.status === 'waiting_for_continuation'
}

export function providerActivityHasError(activity: ProviderActivity): boolean {
  return !activity.declared || activity.status === 'failed' || activity.status === 'incomplete'
}

export function describeProviderActivity(activity: ProviderActivity, t: Translator): string {
  const name = ({ xai: 'xAI', openai: 'OpenAI', anthropic: 'Anthropic' } as Record<string, string>)[activity.provider] ?? activity.provider
  const provider = activity.details?.compatibility === 'unknown' ? `${name} · ${t('prototype.chat.providerCompatibilityUnverified')}` : name
  if (!activity.declared) return `${t('prototype.chat.providerActivityUnexpected')} · ${provider}`
  if (activity.tool !== 'web_search') return t('prototype.chat.providerActivityObserved', { provider, tool: activity.tool })
  if (activity.action === 'open_page' || activity.action === 'find_in_page') {
    const action = t(activity.action === 'open_page' ? 'prototype.chat.providerActionOpenPage' : 'prototype.chat.providerActionFindInPage')
    const statusKeys = {
      running: 'prototype.chat.providerActionRunning', waiting_for_continuation: 'prototype.chat.providerActionWaiting',
      completed: 'prototype.chat.providerActionCompleted', failed: 'prototype.chat.providerActionFailed',
      incomplete: 'prototype.chat.providerActionIncomplete', cancelled: 'prototype.chat.providerActionCancelled',
    } as const
    return t(statusKeys[activity.status], { provider, action })
  }
  if (activity.action && activity.action !== 'search') return t('prototype.chat.providerActivityObserved', { provider, tool: activity.action })
  const key = {
    running: 'prototype.chat.providerSearchRunning',
    waiting_for_continuation: 'prototype.chat.providerSearchWaiting',
    completed: 'prototype.chat.providerSearchCompleted',
    failed: 'prototype.chat.providerSearchFailed',
    incomplete: 'prototype.chat.providerSearchIncomplete',
    cancelled: 'prototype.chat.providerSearchCancelled',
  } as const
  return t(key[activity.status], { provider })
}

export interface ProviderIncompletePresentation {
  readonly messageId: string
  readonly kind?: 'search' | 'request' | 'persistence' | 'stopped'
  readonly reason: string
  readonly message?: string
  readonly hasCompletedToolSteps?: boolean
  readonly retryCheckpointId?: string
  readonly retryError?: string
  readonly continuationUnavailable?: boolean
}

export function readProviderIncompletePresentation(message: ChatMessage): ProviderIncompletePresentation | undefined {
  if (message.role !== 'assistant') return undefined
  const error = message.meta?.turnError
  if (error && typeof error === 'object' && 'source' in error && error.source === 'bridge'
      && 'code' in error && error.code === 'terminal_assistant_metadata_failed') {
    return { messageId: message.id, kind: 'persistence', reason: error.code,
      ...('message' in error && typeof error.message === 'string' ? { message: error.message } : {}),
    }
  }
  const rawContinuation = message.meta?.continuation
  const failedContinuation = rawContinuation && typeof rawContinuation === 'object' && !Array.isArray(rawContinuation)
    && 'status' in rawContinuation && rawContinuation.status === 'failed'
    ? rawContinuation as Record<string, unknown>
    : undefined
  const errorRecord = error && typeof error === 'object' && !Array.isArray(error)
    ? error as Record<string, unknown>
    : undefined
  const retryError = failedContinuation
    ? (typeof failedContinuation.errorMessage === 'string' && failedContinuation.errorMessage.trim()
        ? failedContinuation.errorMessage.trim()
        : typeof errorRecord?.message === 'string' && errorRecord.message.trim()
          ? errorRecord.message.trim()
          : undefined)
    : undefined
  const continuationUnavailable = Boolean(
    failedContinuation && (
      failedContinuation.errorCode === 'chat_continuation_unavailable'
      || errorRecord?.code === 'chat_continuation_unavailable'
    ),
  )
  const continuationFields = {
    ...(retryError ? { retryError } : {}),
    ...(continuationUnavailable ? { continuationUnavailable: true as const } : {}),
  }
  const value = normalizeProviderTurnOutcome(message.meta?.turnOutcome)
  if (!value) {
    const interruption = message.meta?.turnInterruption
    return interruption && typeof interruption === 'object' && 'reason' in interruption && interruption.reason === 'user_stopped'
      ? { messageId: message.id, kind: 'stopped', reason: 'user_stopped', ...continuationFields } : undefined
  }
  // Older Core versions persisted this exact local failure as a retryable
  // Provider interruption. Interpret it without rewriting historical records.
  const legacyMetadataFailure = value.reason === 'provider_activity_interrupted'
    && /^terminal assistant metadata exceeds \d+ durable characters\.$/u.test(value.message ?? '')
  const unfinishedSearch = ['provider_activity_incomplete', 'provider_hosted_activity_incomplete'].includes(value.reason)
    && readMessageProviderActivities(message).some((activity) => activity.tool === 'web_search'
      && (activity.status === 'failed' || activity.status === 'incomplete' || providerActivityIsRunning(activity)))
  const kind = legacyMetadataFailure ? 'persistence'
    : unfinishedSearch || ['hosted_search_unfinished', 'provider_hosted_search_unsupported'].includes(value.reason)
      ? 'search' : 'request'
  return {
    messageId: message.id,
    kind,
    reason: value.reason,
    ...(message.meta?.hasCompletedToolSteps || message.toolCalls?.some(call => call.status === 'completed') ? { hasCompletedToolSteps: true } : {}),
    ...(typeof value.message === 'string' ? { message: value.message } : {}),
    ...(kind !== 'persistence' && value.retryable === true && typeof message.meta?.retryCheckpointId === 'string'
      && message.meta.retryCheckpointId.trim()
      ? { retryCheckpointId: message.meta.retryCheckpointId } : {}),
    ...(kind !== 'persistence' ? continuationFields : {}),
  }
}
