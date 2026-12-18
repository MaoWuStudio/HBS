// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { isSessionArchived } from '@/features/sessions/sessionArchive'
import { isUserFacingSession } from '@/features/sessions/sessionVisibility'
import type { LegacySessionState } from './legacyFrontendClient'

function finiteTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null
}

function lastActivityAt(session: SessionInfo): number | null {
  return finiteTimestamp(session.lastMessageAt)
    ?? finiteTimestamp(session.updatedAt)
    ?? finiteTimestamp(session.createdAt)
}

export function projectLegacySessionStates(
  sessions: readonly SessionInfo[],
): readonly LegacySessionState[] {
  return Object.freeze(sessions
    .filter(isUserFacingSession)
    .map((session) => Object.freeze({
      id: session.id,
      title: session.title,
      createdAt: finiteTimestamp(session.createdAt),
      lastActivityAt: lastActivityAt(session),
      messageCount: Number.isFinite(session.messageCount)
        ? Math.max(0, Math.trunc(session.messageCount))
        : 0,
      archived: isSessionArchived(session),
    })))
}
