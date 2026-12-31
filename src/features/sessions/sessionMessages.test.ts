// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { MessageHistoryPageState } from '@/app/workbenchStoreTypes'
import { resolveSafeChatImagePreview } from '@/features/chat/attachments/chatImagePreview'
import {
  pruneSessionMessageCache,
  RENDERER_MESSAGE_CACHE_SESSION_LIMIT,
} from './sessionMessageCache'
import {
  createSessionMessagePageRequestEpochTracker,
  getRendererMessagePageInflightCountForTests,
  loadRendererMessagePageCoalesced,
  RENDERER_MESSAGE_PAGE_INFLIGHT_LIMIT,
} from './sessionMessagePageRequests'

describe('Renderer session message cache', () => {
  function message(sessionId: string, historySequence: number): ChatMessage {
    return {
      id: `${sessionId}-m${historySequence}`,
      role: historySequence % 2 === 0 ? 'assistant' : 'user',
      content: `${sessionId} message ${historySequence}`,
      timestamp: historySequence,
      historySequence,
      isComplete: true,
    }
  }

  function history(messages: ChatMessage[], hasMore = false): MessageHistoryPageState {
    return {
      hasMore,
      loading: false,
      oldestMessageId: messages[0]?.id ?? null,
      historyRevision: messages.at(-1)?.historySequence ?? 0,
      firstHistorySequence: messages[0]?.historySequence ?? null,
      lastHistorySequence: messages.at(-1)?.historySequence ?? null,
    }
  }

  it('preserves unrelated cached transcript identities when another window is compacted', () => {
    const current = [message('current', 1)]
    const settled = [message('settled', 1)]
    const long = Array.from({ length: 100 }, (_, index) => message('long', index + 1))
    const result = pruneSessionMessageCache({
      currentSessionId: 'current',
      messagesBySession: { current, settled, long },
      messageHistoryBySession: { current: history(current), settled: history(settled), long: history(long) },
      recentSessionIds: ['long', 'settled', 'current'],
    })
    expect(result.messagesBySession.long).toHaveLength(64)
    expect(result.messagesBySession.settled).toBe(settled)
    expect(result.messagesBySession.current).toBe(current)
    expect(settled[0].content).toBe('settled message 1')
  })

  it('retains an open secondary reading window and compacts it after that column closes', () => {
    const current = [message('current', 1)]
    const side = Array.from({ length: 150 }, (_, index) => message('side', index + 1))
    const input = { currentSessionId: 'current', messagesBySession: { current, side }, messageHistoryBySession: { current: history(current), side: { ...history(side), loading: true } }, recentSessionIds: ['side', 'current'] }
    const open = pruneSessionMessageCache({ ...input, viewedSessionIds: ['side'] })
    expect(open.messagesBySession.side).toBe(side)
    expect(open.messageHistoryBySession.side.loading).toBe(true)
    const closed = pruneSessionMessageCache(input)
    expect(closed.messagesBySession.side).toHaveLength(64)
    expect(closed.messageHistoryBySession.side).toMatchObject({ hasMore: true, loading: false })
    expect(pruneSessionMessageCache({ ...input, viewedSessionIds: ['side'], validSessionIds: new Set(['current']) }).messagesBySession.side).toBeUndefined()
  })

  it('bounds 100 settled 64-message conversations to the current plus four LRU entries', () => {
    const sessionIds = Array.from({ length: 100 }, (_, index) => `session-${index}`)
    const messagesBySession = Object.fromEntries(sessionIds.map((sessionId) => [
      sessionId,
      Array.from({ length: 64 }, (_, index) => message(sessionId, index + 1)),
    ]))
    const messageHistoryBySession = Object.fromEntries(sessionIds.map((sessionId) => [
      sessionId,
      history(messagesBySession[sessionId]!),
    ]))

    const result = pruneSessionMessageCache({
      currentSessionId: 'session-99',
      messagesBySession,
      messageHistoryBySession,
      recentSessionIds: sessionIds,
      validSessionIds: new Set(sessionIds),
    })

    expect(Object.keys(result.messagesBySession)).toEqual(['session-95', 'session-96', 'session-97', 'session-98', 'session-99'])
    expect(Object.keys(result.messagesBySession)).toHaveLength(RENDERER_MESSAGE_CACHE_SESSION_LIMIT)
    expect(Object.values(result.messagesBySession).every((messages) => messages.length === 64)).toBe(true)
    expect(Object.keys(result.messageHistoryBySession)).toEqual(Object.keys(result.messagesBySession))
  })

  it('keeps only one settled page per inactive session while preserving optimistic rows', () => {
    const currentMessages = Array.from({ length: 96 }, (_, index) => message('current', index + 1))
    const inactiveMessages: ChatMessage[] = Array.from({ length: 96 }, (_, index) => ({
      ...message('inactive', index + 1),
      attachments: [{ type: 'image' as const, name: 'preview.png', mimeType: 'image/png', content: 'AA==', preview: 'data:image/png;base64,AA==' }],
    }))
    const optimistic: ChatMessage = {
      id: 'inactive-optimistic', role: 'assistant', content: 'still streaming', timestamp: 100, isComplete: false,
      attachments: [{ type: 'image', name: 'live.png', mimeType: 'image/png', content: 'AA==', preview: 'data:image/png;base64,AA==' }],
    }
    inactiveMessages.push(optimistic)

    const result = pruneSessionMessageCache({
      currentSessionId: 'current',
      messagesBySession: { current: currentMessages, inactive: inactiveMessages },
      messageHistoryBySession: { current: history(currentMessages, true), inactive: { ...history(inactiveMessages, false), loading: true } },
      recentSessionIds: ['inactive', 'current'],
    })

    expect(result.messagesBySession.current).toHaveLength(96)
    expect(result.messagesBySession.inactive).toHaveLength(65)
    expect(result.messagesBySession.inactive?.[0]?.historySequence).toBe(33)
    expect(result.messagesBySession.inactive?.at(-1)).toBe(optimistic)
    expect(result.messagesBySession.inactive?.[0]?.attachments?.[0]?.preview).toBeUndefined()
    expect(resolveSafeChatImagePreview(result.messagesBySession.inactive?.[0]?.attachments?.[0] ?? {})).toBe('data:image/png;base64,AA==')
    expect(result.messagesBySession.inactive?.at(-1)?.attachments?.[0]?.preview).toBe('data:image/png;base64,AA==')
    expect(result.messageHistoryBySession.inactive).toMatchObject({
      hasMore: true, loading: false, oldestMessageId: 'inactive-m33', firstHistorySequence: 33, lastHistorySequence: 96,
    })
  })

  it('does not rescan the already protected current transcript', () => {
    const currentMessages = Array.from({ length: 96 }, (_, index) => message('current', index + 1))
    const currentSome = vi.spyOn(currentMessages, 'some')
    const result = pruneSessionMessageCache({
      currentSessionId: 'current',
      messagesBySession: { current: currentMessages },
      messageHistoryBySession: { current: history(currentMessages, true) },
      recentSessionIds: ['current'],
    })
    expect(currentSome).not.toHaveBeenCalled()
    expect(result.messagesBySession.current).toBe(currentMessages)
  })

  it('drops deleted-index and archived inactive conversations from both cache maps', () => {
    const sessionIds = ['current', 'recent', 'archived', 'deleted']
    const messagesBySession = Object.fromEntries(sessionIds.map((sessionId) => [sessionId, [message(sessionId, 1)]]))
    const messageHistoryBySession = Object.fromEntries(sessionIds.map((sessionId) => [sessionId, history(messagesBySession[sessionId]!)]))
    const result = pruneSessionMessageCache({
      currentSessionId: 'current',
      messagesBySession,
      messageHistoryBySession,
      recentSessionIds: sessionIds,
      validSessionIds: new Set(['current', 'recent', 'archived']),
      archivedSessionIds: new Set(['archived']),
    })
    expect(Object.keys(result.messagesBySession)).toEqual(['current', 'recent'])
    expect(Object.keys(result.messageHistoryBySession)).toEqual(['current', 'recent'])
    expect(result.removedSessionIds).toEqual(['archived', 'deleted'])
  })

  it('keeps an inactive session trailing multi-assistant turn complete without tearing off its user prompt', () => {
    const current = [message('current', 1)]
    const inactive: ChatMessage[] = [
      { id: 'early-u', role: 'user', content: 'early', timestamp: 1, historySequence: 1, isComplete: true },
      { id: 'early-a', role: 'assistant', content: 'early reply', timestamp: 2, historySequence: 2, isComplete: true },
      { id: 'turn-u', role: 'user', content: 'big task', timestamp: 3, historySequence: 3, isComplete: true },
      ...Array.from({ length: 90 }, (_, index): ChatMessage => ({
        id: `turn-a-${index}`,
        role: 'assistant',
        content: `step ${index}`,
        timestamp: 4 + index,
        historySequence: 4 + index,
        isComplete: true,
      })),
    ]
    const result = pruneSessionMessageCache({
      currentSessionId: 'current',
      messagesBySession: { current, inactive },
      messageHistoryBySession: { current: history(current), inactive: history(inactive) },
      recentSessionIds: ['inactive', 'current'],
    })
    expect(result.messagesBySession.inactive?.[0]?.id).toBe('turn-u')
    expect(result.messagesBySession.inactive).toHaveLength(91)
    expect(result.messageHistoryBySession.inactive).toMatchObject({
      hasMore: true,
      oldestMessageId: 'turn-u',
      firstHistorySequence: 3,
    })
  })
})

describe('session message page request coalescing', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise })
    return { promise, resolve }
  }

  const emptyPage: RendererMessagePage = {
    messages: [], hasMore: false, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null,
  }

  it('shares one IPC request for the same session, cursor, and limit', async () => {
    const pending = deferred<RendererMessagePage>()
    const loader = { loadMessagePage: vi.fn(() => pending.promise) }
    const request = { sessionId: 'session-741', limit: 64, beforeMessageId: 'm678' }
    const first = loadRendererMessagePageCoalesced(loader, request)
    const duplicate = loadRendererMessagePageCoalesced(loader, request)
    expect(first).toBe(duplicate)
    await vi.waitFor(() => expect(loader.loadMessagePage).toHaveBeenCalledOnce())
    pending.resolve(emptyPage)
    await expect(Promise.all([first, duplicate])).resolves.toEqual([emptyPage, emptyPage])
  })

  it('shares deferred prefetch and history requests while separating explicit normal pages', async () => {
    const pending = deferred<RendererMessagePage>()
    const loader = { loadMessagePage: vi.fn(() => pending.promise), readToolResultText: vi.fn() }
    const request = { sessionId: 'session-741', limit: 64 }
    const prefetch = loadRendererMessagePageCoalesced(loader, request)
    const historyReq = loadRendererMessagePageCoalesced(loader, { ...request, beforeMessageId: null, deferLargeToolResults: true })
    const ordinary = loadRendererMessagePageCoalesced(loader, { ...request, deferLargeToolResults: false })
    const images = loadRendererMessagePageCoalesced(loader, { ...request, includeAssistantImageContent: true })
    expect(prefetch).toBe(historyReq)
    expect(prefetch).not.toBe(ordinary)
    expect(images).not.toBe(prefetch)
    await vi.waitFor(() => expect(loader.loadMessagePage).toHaveBeenCalledTimes(3))
    expect(loader.loadMessagePage).toHaveBeenNthCalledWith(1, { ...request, beforeMessageId: null, deferLargeToolResults: true })
    expect(loader.loadMessagePage).toHaveBeenNthCalledWith(2, { ...request, beforeMessageId: null })
    expect(loader.loadMessagePage).toHaveBeenNthCalledWith(3, { ...request, beforeMessageId: null, includeAssistantImageContent: true, deferLargeToolResults: true })
    pending.resolve(emptyPage)
    await Promise.all([prefetch, historyReq, ordinary, images])
  })

  it('does not merge different cursors and releases a settled request', async () => {
    const loader = { loadMessagePage: vi.fn(async () => emptyPage) }
    await Promise.all([
      loadRendererMessagePageCoalesced(loader, { sessionId: 'session-741', limit: 64, beforeMessageId: 'm678' }),
      loadRendererMessagePageCoalesced(loader, { sessionId: 'session-741', limit: 64, beforeMessageId: 'm614' }),
    ])
    await loadRendererMessagePageCoalesced(loader, { sessionId: 'session-741', limit: 64, beforeMessageId: 'm678' })
    expect(loader.loadMessagePage).toHaveBeenCalledTimes(3)
  })

  it('forgets cold session epochs without allowing an older response to regain ownership', () => {
    const tracker = createSessionMessagePageRequestEpochTracker()
    const first = tracker.begin('session-a')
    expect(tracker.isCurrent('session-a', first)).toBe(true)
    tracker.retainOnly(new Set())
    const second = tracker.begin('session-a')
    expect(tracker.size()).toBe(1)
    expect(tracker.isCurrent('session-a', first)).toBe(false)
    expect(tracker.isCurrent('session-a', second)).toBe(true)
  })

  it('settles only the exact request generation', () => {
    const tracker = createSessionMessagePageRequestEpochTracker()
    const first = tracker.begin('session-a')
    const second = tracker.begin('session-a')
    tracker.settle('session-a', first)
    expect(tracker.isCurrent('session-a', second)).toBe(true)
    tracker.settle('session-a', second)
    expect(tracker.size()).toBe(0)
  })

  it('retains only the current session across hundreds of switches', () => {
    const tracker = createSessionMessagePageRequestEpochTracker()
    const first = tracker.begin('session-0')
    for (let index = 1; index <= 300; index += 1) {
      const sessionId = `session-${index}`
      tracker.retainOnly(new Set([sessionId]))
      tracker.begin(sessionId)
    }
    expect(tracker.size()).toBe(1)
    expect(tracker.isCurrent('session-0', first)).toBe(false)
  })

  it('bounds retained in-flight cursors without cancelling active page reads', async () => {
    const loader = { loadMessagePage: vi.fn(() => new Promise<RendererMessagePage>(() => {})) }
    for (let index = 0; index < 300; index += 1) {
      void loadRendererMessagePageCoalesced(loader, { sessionId: `session-${index}`, limit: 64, beforeMessageId: `message-${index}` })
    }
    await Promise.resolve()
    expect(loader.loadMessagePage).toHaveBeenCalledTimes(300)
    expect(getRendererMessagePageInflightCountForTests(loader)).toBe(RENDERER_MESSAGE_PAGE_INFLIGHT_LIMIT)
  })
})
