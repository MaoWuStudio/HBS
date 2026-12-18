// SPDX-License-Identifier: MPL-2.0
import type {
  RendererMessagePage,
  RendererMessagePageRequest,
} from '@shared/chat/rendererMessagePage'
import type { RendererToolResultReadRequest, RendererToolResultTextPage } from '@shared/chat/rendererToolResultReadback'

export interface RendererMessagePageLoader {
  loadMessagePage: (request: RendererMessagePageRequest) => Promise<RendererMessagePage>
  readToolResultText?: (request: RendererToolResultReadRequest) => Promise<RendererToolResultTextPage>
}

const inFlightByLoader = new WeakMap<
  RendererMessagePageLoader,
  Map<string, Promise<RendererMessagePage>>
>()

export const RENDERER_MESSAGE_PAGE_INFLIGHT_LIMIT = 64

export type SessionMessagePageRequestEpoch = Readonly<{ sequence: number }>

/**
 * Owns renderer page-request generations without retaining every session ever
 * visited. Epochs are compared by object identity, so forgetting a cold session
 * cannot let an older response match a later request (the usual numeric ABA race).
 */
export function createSessionMessagePageRequestEpochTracker() {
  let sequence = 0
  const currentBySession = new Map<string, SessionMessagePageRequestEpoch>()

  const begin = (sessionId: string): SessionMessagePageRequestEpoch => {
    sequence += 1
    const epoch = Object.freeze({ sequence })
    currentBySession.set(sessionId, epoch)
    return epoch
  }

  return {
    begin,
    invalidate: begin,
    isCurrent: (sessionId: string, epoch: SessionMessagePageRequestEpoch) => (
      currentBySession.get(sessionId) === epoch
    ),
    settle: (sessionId: string, epoch: SessionMessagePageRequestEpoch) => {
      if (currentBySession.get(sessionId) === epoch) {
        currentBySession.delete(sessionId)
      }
    },
    retainOnly: (sessionIds: ReadonlySet<string>) => {
      for (const sessionId of currentBySession.keys()) {
        if (!sessionIds.has(sessionId)) currentBySession.delete(sessionId)
      }
    },
    reset: () => {
      currentBySession.clear()
      sequence = 0
    },
    size: () => currentBySession.size,
  }
}

function requestKey(request: Readonly<RendererMessagePageRequest>, deferLargeToolResults: boolean): string {
  return JSON.stringify([
    request.sessionId,
    request.beforeMessageId ?? null,
    request.afterMessageId ?? null,
    request.aroundMessageId ?? null,
    request.limit ?? null,
    request.includeAssistantImageContent === true,
    deferLargeToolResults,
  ])
}

/** Coalesces identical in-flight history pages across hydration/refresh callers. */
export function loadRendererMessagePageCoalesced(
  loader: RendererMessagePageLoader,
  request: Readonly<RendererMessagePageRequest>,
): Promise<RendererMessagePage> {
  let inFlight = inFlightByLoader.get(loader)
  if (!inFlight) {
    inFlight = new Map()
    inFlightByLoader.set(loader, inFlight)
  }
  const deferLargeToolResults = request.deferLargeToolResults ?? typeof loader.readToolResultText === 'function'
  const key = requestKey(request, deferLargeToolResults)
  const existing = inFlight.get(key)
  if (existing) return existing

  const load = () => Promise.resolve()
    .then(() => loader.loadMessagePage({
      sessionId: request.sessionId,
      limit: request.limit,
      beforeMessageId: request.beforeMessageId ?? null,
      ...(request.afterMessageId ? { afterMessageId: request.afterMessageId } : {}),
      ...(request.aroundMessageId ? { aroundMessageId: request.aroundMessageId } : {}),
      ...(request.includeAssistantImageContent ? { includeAssistantImageContent: true } : {}),
      ...(deferLargeToolResults ? { deferLargeToolResults: true } : {}),
    }))
  // Preserve every active request without letting the coalescing registry retain
  // an unbounded number of unique cursors. Overflow calls remain functional but
  // are deliberately not retained by the cache.
  if (inFlight.size >= RENDERER_MESSAGE_PAGE_INFLIGHT_LIMIT) {
    return load()
  }

  const pending = load()
  const tracked = pending.finally(() => {
    if (inFlight?.get(key) === tracked) inFlight.delete(key)
    if (inFlight?.size === 0 && inFlightByLoader.get(loader) === inFlight) {
      inFlightByLoader.delete(loader)
    }
  })
  inFlight.set(key, tracked)
  return tracked
}

export function getRendererMessagePageInflightCountForTests(
  loader: RendererMessagePageLoader,
): number {
  return inFlightByLoader.get(loader)?.size ?? 0
}
