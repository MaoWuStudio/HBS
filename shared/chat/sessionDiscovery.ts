// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from './workbenchMessageProtocol'

export const SESSION_INDEX_PAGE_CHANNEL = 'session:index:page'
export const SESSION_TEXT_SEARCH_CHANNEL = 'session:search:text'

export interface SessionIndexCursor {
  activityAt: number
  sessionId: string
}

export interface SessionIndexPageRequest {
  cursor?: SessionIndexCursor
  includeSessionIds?: string[]
}

export interface SessionIndexPage {
  sessions: SessionInfo[]
  included: SessionInfo[]
  nextCursor: SessionIndexCursor | null
}

export interface SessionSearchRequest {
  query: string
  sessionIds: string[]
  cursor?: { sessionId: string; sequence: number }
}

export interface SessionSearchHit {
  sessionId: string
  messageId: string
  excerpt: string
}

export interface SessionSearchPage {
  hits: SessionSearchHit[]
  nextCursor: NonNullable<SessionSearchRequest['cursor']> | null
  unreadable: number
}
