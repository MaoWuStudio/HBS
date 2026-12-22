// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatTurnControlRequest, ChatTurnControlResult, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'

const cachedDefaultModeByBridge = new WeakMap<object, 'queue' | 'steer'>()

/** Rebuildable per-composer view; ordering and delivery are owned by Main. */
export function useChatTurnControl(sessionId: string | null, enabled = true) {
  const bridge = typeof window !== 'undefined' ? window.workbench?.chatTurnControl : undefined
  const available = enabled && typeof bridge === 'function'
  const initialCachedMode = available && bridge ? cachedDefaultModeByBridge.get(bridge) : undefined
  const [snapshot, setSnapshot] = useState<ChatTurnControlSnapshot | null>(null)
  const [defaultMode, setDefaultMode] = useState<'queue' | 'steer'>(initialCachedMode ?? 'queue')
  const [preferencesLoaded, setPreferencesLoaded] = useState(Boolean(initialCachedMode))
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [acceptedMessageId, setAcceptedMessageId] = useState<string | null>(null)
  const scope = useRef({ sessionId, epoch: 0 })
  const snapshotRef = useRef(snapshot)
  const liveChanges = useRef(0)
  const adoptedErrorRef = useRef<{ sessionId: string; error: string } | null>(null)
  const hasExplicitRequestErrorRef = useRef(false)

  const rememberDefaultMode = useCallback((mode: 'queue' | 'steer') => {
    const activeBridge = typeof window !== 'undefined' ? window.workbench?.chatTurnControl : undefined
    if (typeof activeBridge === 'function') cachedDefaultModeByBridge.set(activeBridge, mode)
    setDefaultMode(mode)
    setPreferencesLoaded(true)
  }, [])

  const accept = useCallback((
    next: ChatTurnControlSnapshot,
    observedBeforeRequest?: number,
    options?: { preserveRequestError?: boolean },
  ) => {
    if (next.sessionId !== scope.current.sessionId) return false
    if (snapshotRef.current?.sessionId === next.sessionId && next.revision < snapshotRef.current.revision) return false
    // Queue revision does not advance for activity-only changes. A delayed IPC
    // receipt must not overwrite a newer live idle/busy observation at that revision.
    if (observedBeforeRequest !== undefined && observedBeforeRequest !== liveChanges.current
      && snapshotRef.current && next.revision <= snapshotRef.current.revision) return false
    snapshotRef.current = next
    setSnapshot(next)
    rememberDefaultMode(next.defaultMode)
    if (!options?.preserveRequestError || !hasExplicitRequestErrorRef.current) {
      hasExplicitRequestErrorRef.current = false
      setError(null)
    }
    return true
  }, [rememberDefaultMode])

  useEffect(() => {
    const previousSessionId = scope.current.sessionId
    const current = { sessionId, epoch: scope.current.epoch + 1 }
    scope.current = current
    snapshotRef.current = null
    const adoptedError =
      previousSessionId === null
      && sessionId !== null
      && adoptedErrorRef.current?.sessionId === sessionId
        ? adoptedErrorRef.current.error
        : null
    adoptedErrorRef.current = null
    hasExplicitRequestErrorRef.current = Boolean(adoptedError)
    const currentBridge = typeof window !== 'undefined' ? window.workbench?.chatTurnControl : undefined
    const cachedMode = typeof currentBridge === 'function' ? cachedDefaultModeByBridge.get(currentBridge) : undefined
    setSnapshot(null); setError(adoptedError); setPending(false); setAcceptedMessageId(null)
    setPreferencesLoaded(Boolean(cachedMode))
    if (cachedMode) setDefaultMode(cachedMode)
    if (!available) return
    const release = window.workbench.onChatTurnControlChanged(next => {
      if (scope.current !== current || next.sessionId !== sessionId) return
      if (accept(next)) liveChanges.current += 1
    })
    const releaseReceipt = window.workbench.onChatSteeringAccepted?.(event => {
      if (scope.current === current && event.sessionId === sessionId) setAcceptedMessageId(event.inputMessageId)
    })
    const request: ChatTurnControlRequest = sessionId ? { type: 'read', sessionId } : { type: 'preferences' }
    const observedBeforeRead = liveChanges.current
    void window.workbench.chatTurnControl(request).then(result => {
      if (scope.current !== current) return
      if (!result.ok) { if (observedBeforeRead === liveChanges.current) setError(result.error); return }
      if (result.snapshot) accept(result.snapshot, observedBeforeRead, { preserveRequestError: true })
      if (result.defaultMode && observedBeforeRead === liveChanges.current) rememberDefaultMode(result.defaultMode)
    }).catch(() => { if (scope.current === current) setError('chat_turn_control_unavailable') })
    return () => {
      release()
      releaseReceipt?.()
      if (scope.current === current) {
        scope.current = { sessionId: current.sessionId, epoch: current.epoch + 1 }
      }
    }
  }, [accept, available, rememberDefaultMode, sessionId])

  useEffect(() => {
    if (!acceptedMessageId) return
    const timer = window.setTimeout(() => setAcceptedMessageId(null), 3000)
    return () => window.clearTimeout(timer)
  }, [acceptedMessageId])

  const request = useCallback(async (command: ChatTurnControlRequest): Promise<ChatTurnControlResult> => {
    const current = scope.current
    const commandSessionId = 'sessionId' in command && typeof command.sessionId === 'string' ? command.sessionId : null
    const matchesActiveScope = () =>
      scope.current === current
      || (current.sessionId === null && commandSessionId !== null && scope.current.sessionId === commandSessionId)
    const observedBeforeRequest = liveChanges.current
    if (!available) return { ok: false, error: 'chat_turn_control_unavailable' }
    setPending(true)
    try {
      const result = await window.workbench.chatTurnControl(command)
      if (!result.ok && result.imageAttachmentIndex !== undefined) {
        // The composer owns image feedback. A rejected upload never reached
        // the queue, so a queue refresh or a generic retry banner is misleading.
        if (matchesActiveScope()) {
          adoptedErrorRef.current = null
          hasExplicitRequestErrorRef.current = false
          setError(null)
        }
        return result
      }
      if (matchesActiveScope()) {
        if (result.ok) {
          adoptedErrorRef.current = null
          hasExplicitRequestErrorRef.current = false
          if (result.snapshot) accept(result.snapshot, observedBeforeRequest)
          if (result.defaultMode && observedBeforeRequest === liveChanges.current) rememberDefaultMode(result.defaultMode)
          setError(null)
        } else {
          hasExplicitRequestErrorRef.current = true
          if (current.sessionId === null && commandSessionId !== null && scope.current.sessionId === null) {
            adoptedErrorRef.current = { sessionId: commandSessionId, error: result.error }
          }
          setError(result.error)
          const readTargetId = scope.current.sessionId ?? commandSessionId
          if (readTargetId) {
            const observedBeforeRead = liveChanges.current
            const fresh = await window.workbench.chatTurnControl({ type: 'read', sessionId: readTargetId })
            if (matchesActiveScope() && fresh.ok && fresh.snapshot) {
              accept(fresh.snapshot, observedBeforeRead, { preserveRequestError: true })
              hasExplicitRequestErrorRef.current = true
              setError(result.error)
            }
          }
        }
      } else if (!result.ok && current.sessionId === null && commandSessionId !== null) {
        adoptedErrorRef.current = { sessionId: commandSessionId, error: result.error }
      }
      return result
    } catch {
      if (matchesActiveScope()) {
        hasExplicitRequestErrorRef.current = true
        if (current.sessionId === null && commandSessionId !== null && scope.current.sessionId === null) {
          adoptedErrorRef.current = { sessionId: commandSessionId, error: 'chat_turn_control_unavailable' }
        }
        setError('chat_turn_control_unavailable')
      } else if (current.sessionId === null && commandSessionId !== null) {
        adoptedErrorRef.current = { sessionId: commandSessionId, error: 'chat_turn_control_unavailable' }
      }
      return { ok: false, error: 'chat_turn_control_unavailable' }
    } finally { if (matchesActiveScope()) setPending(false) }
  }, [accept, available, rememberDefaultMode])

  const currentScope = scope.current.sessionId === sessionId
  return { available, snapshot: snapshot?.sessionId === sessionId ? snapshot : null, defaultMode,
    preferencesLoaded,
    pending: currentScope && pending, error: currentScope ? error : null,
    acceptedMessageId: currentScope ? acceptedMessageId : null, request }
}

export type ChatTurnControlModel = Omit<ReturnType<typeof useChatTurnControl>, 'preferencesLoaded'> & {
  preferencesLoaded?: boolean
}
