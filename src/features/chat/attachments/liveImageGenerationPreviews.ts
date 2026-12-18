// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'

const MAX_LIVE_IMAGE_PREVIEWS = 16
const livePreviewByKey = new Map<string, string>()
const listeners = new Set<() => void>()

function makePreviewKey(sessionId: string | null | undefined, callId: string): string {
  return `${sessionId?.trim() || '_'}:${callId}`
}

function emitChange(): void {
  for (const listener of listeners) {
    listener()
  }
}

export function setLiveImageGenerationPreview(
  sessionId: string | null | undefined,
  callId: string,
  previewDataUrl: string,
): void {
  if (!callId || !previewDataUrl) return
  const key = makePreviewKey(sessionId, callId)
  if (livePreviewByKey.get(key) === previewDataUrl) return
  if (livePreviewByKey.has(key)) {
    livePreviewByKey.delete(key)
  } else if (livePreviewByKey.size >= MAX_LIVE_IMAGE_PREVIEWS) {
    const oldestKey = livePreviewByKey.keys().next().value
    if (oldestKey !== undefined) {
      livePreviewByKey.delete(oldestKey)
    }
  }
  livePreviewByKey.set(key, previewDataUrl)
  emitChange()
}

export function clearLiveImageGenerationPreview(
  sessionId: string | null | undefined,
  callId: string,
): void {
  if (!callId) return
  const key = makePreviewKey(sessionId, callId)
  if (livePreviewByKey.delete(key)) {
    emitChange()
  }
}

export function getLiveImageGenerationPreview(
  sessionId: string | null | undefined,
  callId: string,
): string | undefined {
  if (!callId) return undefined
  return livePreviewByKey.get(makePreviewKey(sessionId, callId)) ?? livePreviewByKey.get(`_:${callId}`)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useLiveImageGenerationPreview(
  sessionId: string | null | undefined,
  callId: string,
): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => getLiveImageGenerationPreview(sessionId, callId),
    () => undefined,
  )
}
