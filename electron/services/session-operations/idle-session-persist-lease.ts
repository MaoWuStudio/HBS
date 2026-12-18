// SPDX-License-Identifier: MPL-2.0
import { getSessionById } from '../persistence/database/app-database'
import { subscribeMainSessionOperationChanges, tryAcquireMainSessionOperation, type MainSessionOperationLease } from './main-session-operation-admission'

export async function acquireIdleSessionPersistLease(
  sessionId: string,
): Promise<MainSessionOperationLease | null> {
  while (true) {
    if (!getSessionById(sessionId)) return null
    const attempt = tryAcquireMainSessionOperation({
      sessionId,
      owner: 'chat_dispatch',
    })
    if (attempt.ok) {
      return attempt.lease
    }
    await new Promise<void>((resolve) => {
      const unsubscribe = subscribeMainSessionOperationChanges((changedSessionId, owner) => {
        if (changedSessionId === sessionId && owner === null) {
          unsubscribe()
          resolve()
        }
      })
      if (attempt.activeOwner === null) {
        unsubscribe()
        resolve()
      }
    })
  }
}
