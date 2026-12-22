// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'

export interface AssistantHubPendingDecision {
  readonly id: string
  readonly sessionId: string
  readonly contactSessionId: string
  readonly contactName: string
  readonly kind: 'approval' | 'question'
  readonly at: number
}

export interface AssistantHubComposerViewportBounds {
  readonly left: number
  readonly width: number
  readonly bottom: number
}

export interface AssistantHubHostState {
  readonly activeContactSessionId: string | null
  readonly pendingDecisions: readonly AssistantHubPendingDecision[]
  readonly composerViewportBounds: AssistantHubComposerViewportBounds | null
}

const EMPTY_STATE: AssistantHubHostState = {
  activeContactSessionId: null,
  pendingDecisions: [],
  composerViewportBounds: null,
}

let state: AssistantHubHostState = EMPTY_STATE
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function sameDecisions(
  left: readonly AssistantHubPendingDecision[],
  right: readonly AssistantHubPendingDecision[],
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!
    const b = right[i]!
    if (
      a.id !== b.id
      || a.sessionId !== b.sessionId
      || a.contactSessionId !== b.contactSessionId
      || a.contactName !== b.contactName
      || a.kind !== b.kind
      || a.at !== b.at
    ) {
      return false
    }
  }
  return true
}

export function narrowAssistantPendingDecisions(raw: unknown): AssistantHubPendingDecision[] {
  if (!Array.isArray(raw)) return []
  const out: AssistantHubPendingDecision[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    if (
      typeof item.id !== 'string' || !item.id.trim()
      || typeof item.sessionId !== 'string' || !item.sessionId.trim()
      || typeof item.contactSessionId !== 'string' || !item.contactSessionId.trim()
      || typeof item.contactName !== 'string'
      || (item.kind !== 'approval' && item.kind !== 'question')
      || typeof item.at !== 'number' || !Number.isFinite(item.at)
    ) {
      continue
    }
    out.push({
      id: item.id,
      sessionId: item.sessionId,
      contactSessionId: item.contactSessionId,
      contactName: item.contactName,
      kind: item.kind,
      at: item.at,
    })
  }
  return out
}

export function getAssistantHubHostState(): AssistantHubHostState {
  return state
}

export function setAssistantHubActiveContactSession(sessionId: string | null): void {
  const normalized = typeof sessionId === 'string' && sessionId.trim() ? sessionId : null
  if (state.activeContactSessionId === normalized) return
  state = { ...state, activeContactSessionId: normalized }
  emit()
}

export function setAssistantHubPendingDecisions(decisions: readonly AssistantHubPendingDecision[]): void {
  if (sameDecisions(state.pendingDecisions, decisions)) return
  state = { ...state, pendingDecisions: [...decisions] }
  emit()
}

export function setAssistantHubComposerViewportBounds(bounds: AssistantHubComposerViewportBounds | null): void {
  const prev = state.composerViewportBounds
  if (prev === bounds) return
  if (prev && bounds && prev.left === bounds.left && prev.width === bounds.width && prev.bottom === bounds.bottom) return
  state = { ...state, composerViewportBounds: bounds }
  emit()
}

export function clearAssistantHubHostState(): void {
  if (state.activeContactSessionId === null && state.pendingDecisions.length === 0 && state.composerViewportBounds === null) return
  state = EMPTY_STATE
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useAssistantHubHostState(): AssistantHubHostState {
  return useSyncExternalStore(subscribe, getAssistantHubHostState, getAssistantHubHostState)
}
