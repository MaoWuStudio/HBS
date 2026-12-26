// SPDX-License-Identifier: MPL-2.0
import { registerAppShutdownActivity } from '../config/app-shutdown-activity'
export type MainSessionOperationOwner =
  | 'chat_dispatch'
  | 'manual_context_compaction'
  | 'history_mutation'

export interface MainSessionOperationLease {
  readonly sessionId: string
  readonly owner: MainSessionOperationOwner
  /**
   * Atomically changes the operation class while retaining the same exclusive
   * session lease. This is used by an admitted chat only for a bounded history
   * migration before it resumes dispatch ownership.
   */
  transition(nextOwner: MainSessionOperationOwner): boolean
  release(): void
}

export type MainSessionOperationAdmission =
  | Readonly<{ ok: true; lease: MainSessionOperationLease }>
  | Readonly<{ ok: false; activeOwner: MainSessionOperationOwner | null }>

interface ActiveMainSessionOperation {
  owner: MainSessionOperationOwner
  readonly inputMessageId?: string
  readonly readRetryAt?: () => number | undefined
  token: symbol
}

const activeOperations = new Map<string, ActiveMainSessionOperation>()
registerAppShutdownActivity(sink => {
  for (const [id, operation] of activeOperations) sink.session(id, operation)
})
const observers = new Set<(sessionId: string, owner: MainSessionOperationOwner | null) => void>()

/** Read-only lifecycle observation; listeners never acquire or release another owner's lease. */
export function subscribeMainSessionOperationChanges(
  observer: (sessionId: string, owner: MainSessionOperationOwner | null) => void,
): () => void {
  observers.add(observer)
  return () => { observers.delete(observer) }
}

function notifyOperationChanged(sessionId: string): void {
  const owner = getActiveMainSessionOperationOwner(sessionId)
  for (const observer of observers) {
    try { observer(sessionId, owner) } catch (error) { console.warn('[SessionOperation] Observer failed:', error) }
  }
}

/** Read-only view used by synchronous Main-owned persistence admission. */
export function getActiveMainSessionOperationOwner(
  sessionIdInput: string,
): MainSessionOperationOwner | null {
  const sessionId = sessionIdInput.trim()
  if (!sessionId) return null
  return activeOperations.get(sessionId)?.owner ?? null
}

/** The admitted input also identifies the caller while an answer is still pending. */
export function getActiveMainSessionInputId(sessionId: string) {
  return activeOperations.get(sessionId.trim())?.inputMessageId
}

/** Only the live dispatch can supply a retry deadline. No provider error text or history. */
export function getActiveMainSessionRetryAt(sessionId: string) {
  const operation = activeOperations.get(sessionId.trim())
  return operation?.owner === 'chat_dispatch' ? operation.readRetryAt?.() : undefined
}

/** Serializes Main-owned operations that can replace one session's context. */
export function tryAcquireMainSessionOperation(input: {
  sessionId: string
  owner: MainSessionOperationOwner
  inputMessageId?: string | undefined
  readRetryAt?: () => number | undefined
}): MainSessionOperationAdmission {
  const sessionId = input.sessionId.trim()
  if (!sessionId) return { ok: false, activeOwner: null }

  const activeOwner = getActiveMainSessionOperationOwner(sessionId)
  if (activeOwner) return { ok: false, activeOwner }

  const token = Symbol(input.owner)
  activeOperations.set(sessionId, { owner: input.owner, token,
    ...(input.readRetryAt && { readRetryAt: input.readRetryAt }),
    ...(input.inputMessageId && { inputMessageId: input.inputMessageId }) })
  notifyOperationChanged(sessionId)
  let released = false
  let currentOwner = input.owner
  return {
    ok: true,
    lease: {
      sessionId,
      get owner() {
        return currentOwner
      },
      transition(nextOwner) {
        if (released) return false
        const active = activeOperations.get(sessionId)
        if (!active || active.token !== token) return false
        active.owner = nextOwner
        currentOwner = nextOwner
        notifyOperationChanged(sessionId)
        return true
      },
      release() {
        if (released) return
        released = true
        if (activeOperations.get(sessionId)?.token === token) {
          activeOperations.delete(sessionId)
          notifyOperationChanged(sessionId)
        }
      },
    },
  }
}
