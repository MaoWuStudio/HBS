// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'

/** Each mounted owner publishes its existing observation and withdraws it on unmount. */
function mountedObservations<T>() {
  const owners = new Set<T>()
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach(listener => listener())
  return {
    owners,
    publish(value: T) {
      owners.add(value)
      notify()
      return () => { owners.delete(value); notify() }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export interface ExtensionHostTelemetryContext {
  sessionId?: string | null
  workspacePath?: string | null
  draftScope?: 'main' | 'side'
}

interface ComposerObservation {
  sessionId: string
  draftScope: 'main' | 'side'
  workspacePath: string | null
  contextRatio?: number
  provider?: string
  model?: string
  endpointFingerprint?: string
  credentialId?: string
}

const composers = mountedObservations<ComposerObservation>()
const repositories = mountedObservations<{ pathKey: string; changes: number; branch?: string }>()
const idle = () => () => {}

export function usePublishComposerObservation(input: Omit<ComposerObservation, 'sessionId'> & { sessionId: string | null; visible: boolean }) {
  const { sessionId, draftScope, workspacePath, contextRatio, provider, model, endpointFingerprint, credentialId, visible } = input
  const last = useRef<ComposerObservation | undefined>(undefined)
  useEffect(() => {
    if (!sessionId) { last.current = undefined; return }
    // The composer suspends estimation while hidden. Retain its last estimate only for the same target.
    const previous = last.current
    const ratio = !visible && previous?.sessionId === sessionId && previous.model === model && previous.provider === provider
      && previous.endpointFingerprint === endpointFingerprint && previous.draftScope === draftScope ? previous.contextRatio : contextRatio
    last.current = { sessionId, draftScope, workspacePath, contextRatio: ratio, provider, model, endpointFingerprint, credentialId }
    return composers.publish(last.current)
  }, [sessionId, draftScope, workspacePath, contextRatio, provider, model, endpointFingerprint, credentialId, visible])
}

export function useComposerObservation(sessionId: string | null, scope?: 'main' | 'side') {
  const read = () => {
    let fallback: ComposerObservation | undefined
    for (const item of composers.owners) {
      if (item.sessionId !== sessionId) continue
      if (item.draftScope === (scope ?? 'main')) return item
      if (!scope) fallback = item
    }
    return fallback
  }
  return useSyncExternalStore(sessionId ? composers.subscribe : idle, read)
}

export function usePublishGitObservation(path: string, changes?: number, branch?: string | null) {
  const pathKey = normalizePathKey(path)
  useEffect(() => {
    if (pathKey && changes !== undefined) return repositories.publish({ pathKey, changes, branch: branch ?? undefined })
  }, [pathKey, changes, branch])
}

export function useGitObservation(path?: string | null) {
  const pathKey = path ? normalizePathKey(path) : null
  const read = () => {
    let latest
    for (const item of repositories.owners) if (item.pathKey === pathKey) latest = item
    return latest
  }
  return useSyncExternalStore(pathKey ? repositories.subscribe : idle, read)
}
