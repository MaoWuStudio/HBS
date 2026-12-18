// SPDX-License-Identifier: MPL-2.0

import { useEffect, useMemo, useState } from 'react'
import {
  mergeSessionCacheUsageSummaries,
  summarizeSessionCacheUsage,
  type SessionCacheUsageResponse,
  type SessionCacheUsageSummary,
} from '@shared/chat/sessionCacheUsage'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'

export interface UseSessionCacheUsageOptions {
  readonly sessionId: string | null | undefined
  readonly enabled: boolean
  readonly messages: readonly ChatMessage[]
  readonly hasOlderHistory: boolean
  readonly hasNewerHistory?: boolean
  readonly historyRevision?: number
}

const EMPTY_SUMMARY: SessionCacheUsageSummary = {
  cachedInputTokens: null,
  cacheMeasuredInputTokens: null,
  hasAssistantMessage: false,
}

export function useSessionCacheUsage({
  sessionId,
  enabled,
  messages,
  hasOlderHistory,
  hasNewerHistory = false,
  historyRevision,
}: UseSessionCacheUsageOptions): SessionCacheUsageSummary | undefined {
  const localSummary = useMemo(
    () => (enabled ? summarizeSessionCacheUsage(messages) : undefined),
    [enabled, messages],
  )

  const readBridge = typeof window !== 'undefined'
    && typeof window.workbench?.readSessionCacheUsage === 'function'
    ? window.workbench.readSessionCacheUsage
    : undefined

  const normalizedSessionId = sessionId?.trim() ?? ''
  const needFullRemote = enabled
    && Boolean(normalizedSessionId)
    && hasNewerHistory
    && Boolean(readBridge)
  const needPrefixRemote = enabled
    && Boolean(normalizedSessionId)
    && hasOlderHistory
    && !hasNewerHistory
    && Boolean(readBridge)
  const firstMessageId = messages[0]?.id
  const requestBeforeMessageId = needPrefixRemote ? firstMessageId : undefined

  const requestKey = needFullRemote
    ? `full:${normalizedSessionId}:${String(historyRevision ?? '')}`
    : needPrefixRemote
      ? `prefix:${normalizedSessionId}:${requestBeforeMessageId ?? ''}:${String(historyRevision ?? '')}`
      : null

  const [remoteState, setRemoteState] = useState<{
    readonly key: string
    readonly response: SessionCacheUsageResponse
  } | null>(null)

  useEffect(() => {
    if (!requestKey || !readBridge || !normalizedSessionId) return
    let cancelled = false
    const payload = requestBeforeMessageId
      ? { sessionId: normalizedSessionId, beforeMessageId: requestBeforeMessageId }
      : { sessionId: normalizedSessionId }
    void readBridge(payload)
      .then((response) => {
        if (cancelled) return
        setRemoteState({ key: requestKey, response })
      })
      .catch(() => {
        // Fault isolation: leave remoteState unset so partial totals are not misreported.
      })
    return () => {
      cancelled = true
    }
  }, [requestKey, readBridge, normalizedSessionId, requestBeforeMessageId])

  return useMemo(() => {
    if (!enabled || !localSummary) return undefined
    if (needFullRemote) {
      return remoteState?.key === requestKey ? remoteState.response : EMPTY_SUMMARY
    }
    if (needPrefixRemote) {
      if (remoteState?.key !== requestKey) {
        return {
          cachedInputTokens: null,
          cacheMeasuredInputTokens: null,
          hasAssistantMessage: localSummary.hasAssistantMessage,
          ...(localSummary.latest ? { latest: localSummary.latest } : {}),
        }
      }
      return firstMessageId
        ? mergeSessionCacheUsageSummaries(remoteState.response, localSummary)
        : remoteState.response
    }
    return localSummary
  }, [
    enabled,
    localSummary,
    needFullRemote,
    needPrefixRemote,
    remoteState,
    requestKey,
    firstMessageId,
  ])
}
