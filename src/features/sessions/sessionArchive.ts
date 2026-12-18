// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'

export function normalizePositiveTimestamp(raw: unknown): number | undefined {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
  return Number.isFinite(value) && value > 0 ? value : undefined
}

export function isSessionArchived(session: SessionInfo): boolean {
  return typeof session.archivedAt === 'number'
    || typeof normalizePositiveTimestamp(session.metadata?.archivedAt) === 'number'
}

export function isSessionArchiveExcluded(session: SessionInfo): boolean {
  return session.archiveExcluded === true || session.metadata?.archiveExcluded === true
}
