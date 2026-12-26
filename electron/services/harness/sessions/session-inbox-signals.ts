// SPDX-License-Identifier: MPL-2.0

interface SessionInboxWakeTarget {
  wake(sessionId: string): void
}

let activeGlobalArbiter: SessionInboxWakeTarget | null = null
const composerDraftListeners = new Set<(sessionId: string) => void>()

export function notifySessionInboxChanged(sessionId: string): void {
  activeGlobalArbiter?.wake(sessionId)
}

export function notifySessionComposerDraftChanged(sessionId: string): void {
  activeGlobalArbiter?.wake(sessionId)
  for (const listener of composerDraftListeners) {
    try { listener(sessionId) } catch { /* Listener isolation */ }
  }
}

export function subscribeSessionComposerDraftChanged(listener: (sessionId: string) => void): () => void {
  composerDraftListeners.add(listener)
  return () => { composerDraftListeners.delete(listener) }
}

export function installGlobalSessionInboxWakeArbiter(arbiter: SessionInboxWakeTarget | null): void {
  activeGlobalArbiter = arbiter
}
