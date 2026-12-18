// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../../config/app-shutdown-activity'
import { randomUUID } from 'node:crypto'

export const SELECTION_AI_PROVIDER_SESSION_PREFIX = 'selection-ai-provider:' as const

type SelectionAiProviderSessionEntry = Readonly<{
  scope: SelectionAiProviderSessionScope
  externalRequestId: string | null
  providerSessionId: string
  stop: (providerSessionId: string) => void
}>

export type SelectionAiProviderSessionScope = 'transient' | 'persisted'

export type SelectionAiProviderSessionRegistration = Readonly<{
  release: () => void
}>

const activeEntries = new Set<SelectionAiProviderSessionEntry>()
registerAppShutdownActivity(sink => {
  for (const entry of activeEntries) sink.operation(entry)
})
const activeEntriesByExternalRequestId = new Map<
  SelectionAiProviderSessionScope,
  Map<string, SelectionAiProviderSessionEntry>
>([
  ['transient', new Map()],
  ['persisted', new Map()],
])

/** Main-only provider scope; renderer request ids never enter provider identity. */
export function createSelectionAiProviderSessionId(): string {
  return `${SELECTION_AI_PROVIDER_SESSION_PREFIX}${randomUUID()}`
}

/**
 * Binds a renderer correlation id to a Main-only provider id for cancellation.
 * Duplicate active correlation ids fail closed so a stop cannot target ambiguously.
 */
export function registerSelectionAiProviderSession(input: Readonly<{
  scope?: SelectionAiProviderSessionScope
  externalRequestId?: string
  providerSessionId: string
  stop: (providerSessionId: string) => void
}>): SelectionAiProviderSessionRegistration | null {
  if (isAppShutdownCommitted()) throw new Error('The host is shutting down.')
  const scope = input.scope ?? 'transient'
  const scopedEntries = activeEntriesByExternalRequestId.get(scope)!
  const externalRequestId = input.externalRequestId?.trim() || null
  if (externalRequestId && scopedEntries.has(externalRequestId)) {
    return null
  }

  const entry: SelectionAiProviderSessionEntry = Object.freeze({
    scope,
    externalRequestId,
    providerSessionId: input.providerSessionId,
    stop: input.stop,
  })
  activeEntries.add(entry)
  if (externalRequestId) {
    scopedEntries.set(externalRequestId, entry)
  }

  let released = false
  return Object.freeze({
    release() {
      if (released) return
      released = true
      activeEntries.delete(entry)
      if (
        entry.externalRequestId
        && scopedEntries.get(entry.externalRequestId) === entry
      ) {
        scopedEntries.delete(entry.externalRequestId)
      }
    },
  })
}

export function stopSelectionAiProviderSession(externalRequestId: string): boolean {
  return stopSelectionAiProviderSessionInScope('transient', externalRequestId)
}

export function stopPersistedSelectionAiProviderSession(externalRequestId: string): boolean {
  return stopSelectionAiProviderSessionInScope('persisted', externalRequestId)
}

function stopSelectionAiProviderSessionInScope(
  scope: SelectionAiProviderSessionScope,
  externalRequestId: string,
): boolean {
  const normalizedRequestId = externalRequestId.trim()
  if (!normalizedRequestId) return false
  const entry = activeEntriesByExternalRequestId.get(scope)!.get(normalizedRequestId)
  if (!entry) return false
  entry.stop(entry.providerSessionId)
  return true
}

export function stopAllSelectionAiProviderSessions(): number {
  const entries = [...activeEntries].filter((entry) => entry.scope === 'transient')
  for (const entry of entries) {
    entry.stop(entry.providerSessionId)
  }
  return entries.length
}
