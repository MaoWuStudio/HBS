// SPDX-License-Identifier: MPL-2.0
import { revokeMainSessionRuntimeAuthority } from '../persistence/session-runtime-authority-lifecycle'
import { getDb, getSessionById, isSessionTrashedMetadata, patchMainSessionMetadataFields, trashSession } from '../persistence/database/app-database'
import { restoreSessionFromTrashWithTranscriptOwnerInDatabase } from '../persistence/database/session-trash-restore'
import { deleteSessionsCompletely } from './session-deletion'

export function sessionLifecycle(id: string) {
  const session = getSessionById(id)
  if (!session) throw new Error('会话不存在。')
  const archivedAt = typeof session.metadata?.archivedAt === 'number' ? session.metadata.archivedAt : null
  const trashedAt = isSessionTrashedMetadata(session.metadata) ? Date.parse(String(session.metadata?.trashedAt)) : null
  const state = trashedAt !== null ? 'trashed' as const : archivedAt !== null ? 'archived' as const : 'active' as const
  return { sessionId: id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt,
    messageCount: session.messageCount, archivedAt, trashedAt, state }
}

const deleting = new Set<string>()

// Callers prove ownership before invoking these synchronous visibility transitions.
export function changeSessionLifecycle(id: string, action: 'archive' | 'unarchive' | 'trash' | 'restore') {
  if (deleting.has(id)) throw new Error('会话正在删除。')
  const { state } = sessionLifecycle(id)
  if (action === 'trash') return void trashSession(id)
  if (action === 'restore') {
    if (state === 'trashed') restoreSessionFromTrashWithTranscriptOwnerInDatabase(getDb(), id)
    return
  }
  if (state === 'trashed') throw new Error('请先从回收站恢复会话。')
  if (action === 'archive' && state === 'active') {
    patchMainSessionMetadataFields(id, { set: { archivedAt: Date.now(), archiveReason: 'manual' } })
    revokeMainSessionRuntimeAuthority(id, 'session_archived')
  }
  if (action === 'unarchive' && state === 'archived') patchMainSessionMetadataFields(id, { remove: ['archivedAt', 'archiveReason'] })
}
export async function deleteScopedSessions(ids:readonly string[]) {
  if (ids.some(id=>deleting.has(id))) throw new Error('会话正在删除。')
  for (const id of ids) deleting.add(id)
  try { return await deleteSessionsCompletely(ids) }
  finally { for (const id of ids) deleting.delete(id) }
}
