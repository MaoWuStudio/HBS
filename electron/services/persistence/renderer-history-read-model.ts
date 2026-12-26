// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { RENDERER_MESSAGE_CACHE_SESSION_LIMIT, type RendererMessagePage, type RendererMessagePageRequest } from '@shared/chat/rendererMessagePage'
import type { SessionNavigationOutline } from '@shared/chat/sessionNavigationOutline'
import type { SessionCacheUsageRequest, SessionCacheUsageResponse } from '@shared/chat/sessionCacheUsage'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { SessionIndexPage, SessionIndexPageRequest, SessionSearchPage, SessionSearchRequest } from '@shared/chat/sessionDiscovery'
import { readSessionIndexPage, searchSessionText } from './session-discovery'
import { readContextCompactionSegmentsInDatabase } from '../harness/compaction/context-compaction-session-store'
import { projectManualContextCompactionFoldsOntoDbMessages } from '../harness/compaction/context-compaction-message-projection'
import { getMessagePageFromDatabase } from './database/app-database'
import { projectHarnessCoreMessagesForRenderer } from './database/harness-core-message-renderer-projection'
import { readHbsHarnessCoreSessionMessagePageInDatabase } from './database/hbs-harness-core-session-history-read'
import { assertEmptyUnassignedHarnessSessionTranscriptInDatabase, resolveHarnessSessionTranscriptOwnerInDatabase } from './database/harness-session-transcript-owner'
import { projectRendererMessagePage } from './renderer-message-page-read-model'
import { readSessionNavigationOutlineInDatabase } from './session-navigation-outline-read-model'
import { readSessionCacheUsageInDatabase } from './session-cache-usage-read-model'
import { listLiveSessionIndexFromDatabase } from './database/session-read-model'
import { projectRendererSessionIndexCandidates } from './session-index-projection'

export type HistoryRead = { page: RendererMessagePageRequest } | { outline: string }
  | { index: true } | { cacheUsage: SessionCacheUsageRequest }
  | { indexPage: SessionIndexPageRequest } | { search: SessionSearchRequest }
export type HistoryResult = RendererMessagePage | SessionNavigationOutline | SessionInfo[] | SessionCacheUsageResponse
  | SessionIndexPage | SessionSearchPage

// Only used on the worker's private read-only connection. data_version includes
// commits that change a projection or pending rewind without changing historyRevision.
// postMessage clones every reply, so consumers cannot mutate the cached page.
export function createRendererHistoryWorkerReader(database: Database.Database) {
  if (!database.readonly) throw new Error('renderer_history_worker_requires_readonly_connection')
  let version: unknown
  const pages = new Map<string, { key: string; page: RendererMessagePage }>()
  return (input: HistoryRead): HistoryResult => {
    if (!('page' in input) || input.page.includeAssistantImageContent || !input.page.deferLargeToolResults) {
      return readRendererHistoryInDatabase(database, input)
    }
    return database.transaction(() => {
      const current = database.pragma('data_version', { simple: true })
      if (current !== version) {
        version = current
        pages.clear()
      }
      const { sessionId, limit, beforeMessageId, afterMessageId, aroundMessageId } = input.page
      const key = JSON.stringify([limit, beforeMessageId, afterMessageId, aroundMessageId])
      const previous = pages.get(sessionId)
      const page = previous?.key === key ? previous.page : readRendererHistoryInDatabase(database, input) as RendererMessagePage
      pages.delete(sessionId)
      if (page.messages.length && page.messages.every(message => message.isComplete)) {
        pages.set(sessionId, { key, page })
        if (pages.size > RENDERER_MESSAGE_CACHE_SESSION_LIMIT) pages.delete(pages.keys().next().value!)
      }
      return page
    })()
  }
}

export function readRendererHistoryInDatabase(database: Database.Database, input: HistoryRead): HistoryResult {
  return database.transaction(() => {
    if ('indexPage' in input) return readSessionIndexPage(database, input.indexPage)
    if ('search' in input) return searchSessionText(database, input.search)
    if ('index' in input) return projectRendererSessionIndexCandidates(listLiveSessionIndexFromDatabase(database))
    if ('cacheUsage' in input) return readSessionCacheUsageInDatabase(database, input.cacheUsage)
    if ('outline' in input) return readSessionNavigationOutlineInDatabase(database, input.outline)
    const { sessionId, includeAssistantImageContent, deferLargeToolResults, ...position } = input.page
    const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
    if (owner === 'unassigned_v1') {
      assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
      return { messages: [], hasMore: false, historyRevision: 0, firstHistorySequence: null, lastHistorySequence: null }
    }
    const request = { sessionId, ...position }
    if (owner === 'core_v1') {
      const page = readHbsHarnessCoreSessionMessagePageInDatabase(database, {
        ...request,
        ...(includeAssistantImageContent ? { includeAssistantImageContent } : {}),
        ...(deferLargeToolResults ? { deferLargeToolResults } : {}),
      })
      return projectRendererMessagePage(sessionId, page, deferLargeToolResults)
    }
    const page = getMessagePageFromDatabase(database, request)
    return projectRendererMessagePage(sessionId, {
      ...page, messages: projectManualContextCompactionFoldsOntoDbMessages(
        projectHarnessCoreMessagesForRenderer(page.messages), readContextCompactionSegmentsInDatabase(database, sessionId),
      ),
    })
  })()
}
