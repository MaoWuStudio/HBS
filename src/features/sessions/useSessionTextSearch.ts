// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState } from 'react'
import type { SessionSearchHit, SessionSearchPage, SessionSearchRequest } from '@shared/chat/sessionDiscovery'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { isUserFacingSession } from './sessionVisibility'

async function* searchPages(ids: string[], query: string) {
  for (let offset = 0; offset < ids.length; offset += 100) {
    const sessionIds = ids.slice(offset, offset + 100)
    let cursor: SessionSearchRequest['cursor']
    do {
      const page = await window.workbench.searchSessionText({ query, sessionIds, cursor })
      yield page
      cursor = page.nextCursor ?? undefined
    } while (cursor)
  }
}

export function useSessionTextSearch(query: string, sessions: SessionInfo[], limit: number) {
  const ids = useMemo(() => query ? JSON.stringify(sessions.filter(isUserFacingSession).map(item => item.id)) : '', [sessions, query])
  const search = useMemo(() => {
    if (!ids || typeof window.workbench?.searchSessionText !== 'function') return null
    return {
      pages: searchPages(JSON.parse(ids) as string[], query), hits: [] as SessionSearchHit[],
      unreadable: 0, done: false, error: '', pending: undefined as Promise<IteratorResult<SessionSearchPage, void>> | undefined,
    }
  }, [ids, query])
  const [result, setResult] = useState<{
    search: typeof search; hits: SessionSearchHit[]; scanning: boolean; incomplete: boolean; unreadable: number; error: string
  }>()
  useEffect(() => {
    if (!search) return
    let cancelled = false
    const publish = () => {
      if (!cancelled) setResult({ search, hits: search.hits.slice(), scanning: !search.done && search.hits.length <= limit,
        incomplete: !search.done, error: search.error, unreadable: search.unreadable })
    }
    // Keep one lookahead hit for the existing "show more" row. A query change
    // abandons the iterator, with at most one in-flight IPC page left to settle.
    const advance = async () => {
      try {
        while (!cancelled && !search.done && search.hits.length <= limit) {
          const next = await (search.pending ??= search.pages.next())
          if (cancelled) return
          search.pending = undefined
          if (next.done) { search.done = true; break }
          search.hits.push(...next.value.hits)
          search.unreadable += next.value.unreadable
          if (next.value.hits.length) publish()
        }
      } catch (failure) {
        search.error = String(failure)
        search.done = true
      }
      publish()
    }
    void advance()
    return () => { cancelled = true }
  }, [search, limit])
  return result && result.search === search ? result : { hits: [], scanning: Boolean(search), incomplete: Boolean(search), error: '', unreadable: 0 }
}
