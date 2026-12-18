// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { isTransientWorkspacePath } from '@shared/workspace/workspacePathGuards'
import { getDb, getSessionSecurityInstanceId } from '../../persistence/database/app-database'
import { resolveSessionCompaction } from '../../harness/agents/agent-runtime-context-policy'
import { loadConfig } from '../../config/config-store'
import { HBS_HARNESS_CORE_SESSION_STATE_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import { isHbsHarnessCoreSessionProfile } from '../../persistence/database/hbs-harness-core-session-profile'
import { readHbsHarnessCoreContextCheckpointsInDatabase } from '../../persistence/database/hbs-harness-storage'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from '../../persistence/database/ordinary-chat-session-admissibility'
import { getSessionHistoryLineageHead, readSessionHistoryEntryPositions } from '../../persistence/database/session-history-lineage'

export function digestHandoff(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Read only public ordinary conversations. A dedicated role needs a separate audience projection. */
export function readHandoffSource(sessionId: string) {
  const db = getDb()
  return db.inTransaction ? readSourceInTransaction(sessionId)
    : db.transaction(() => readSourceInTransaction(sessionId)).deferred()
}

function readSourceInTransaction(sessionId: string) {
  const db = getDb()
  const admitted = inspectOrdinaryChatSessionAdmissibilityInDatabase(db, sessionId)
  if (admitted.status !== 'admissible') return
  const session = admitted.session
  const metadata = session.metadata ?? {}
  const nav = projectSessionIndexNavigationFields(metadata, session.messageCount)
  if (!isHbsHarnessCoreSessionProfile(metadata) || nav.sessionKind !== 'conversation' || nav.provisionalDraft || nav.extensionAssistantApp
      || metadata.workspaceSlot !== undefined || metadata.extensionAssistantApp !== undefined
      || metadata.archivedAt != null || metadata[AGENT_TASK_METADATA_KEY] !== undefined
      || hasSecretaryProfile(metadata) || hasExtensionAgentProfile(metadata) || metadata.sessionProfile === 'extension-agent'
      || typeof metadata.sessionProfile === 'string' && metadata.sessionProfile.startsWith('secretary-')
      || metadata.secretaryBackground || metadata.extensionBackground || metadata.temporary || metadata.privacyMode
      || metadata.private || metadata.incognito || metadata.historyDisabled || metadata.historyEnabled === false
      || isTransientWorkspacePath(nav.workspacePath)) return

  const revision = db.prepare('SELECT revision FROM ' + HBS_HARNESS_CORE_SESSION_STATE_TABLE + ' WHERE session_id=?').pluck().get(sessionId)
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision)) return
  const head = getSessionHistoryLineageHead(db, sessionId)
  const checkpoints = readHbsHarnessCoreContextCheckpointsInDatabase(db, sessionId)
  const reset = [...checkpoints].reverse().find(item => !item.summary.length)
  const start = reset?.sourceMessageCount ?? 0
  const positions = Array.from(readSessionHistoryEntryPositions(db, sessionId, head).values())
  const ids = positions.map(item => item.messageId)
  const authority = digestHandoff([sessionId, getSessionSecurityInstanceId(sessionId), session.createdAt, metadata.sessionProfile, nav.workspaceCollectionId, nav.workspacePath,
    metadata.agentProfileId, reset?.id])
  const hash = (count: number) => digestHandoff(positions.slice(0, count))
  return { sessionId, metadata, authority, ids, start, checkpoints, revision, hash }
}

export type HandoffSource = NonNullable<ReturnType<typeof readHandoffSource>>

/** Only return current-lineage, locally readable evidence. Never return a resumable command. */
export function readCurrentHandoff(sessionId: string) {
  const db = getDb()
  return db.transaction(() => {
    const any = db.prepare('SELECT 1 FROM chat_handoff_operations WHERE session_id=? LIMIT 1').get(sessionId)
    if (!any) return
    const source = readHandoffSource(sessionId)
    if (!source || resolveSessionCompaction(loadConfig(), source.metadata).compactionPrompt.mode !== 'host_summary') return
    const rows = db.prepare(`SELECT op.operation_id AS operationId, op.source_hash AS hash,
      CASE WHEN json_valid(op.source_ids) THEN json_array_length(op.source_ids) END AS count,
      r.version, r.body AS text, r.created_at AS createdAt
      FROM chat_handoff_operations op JOIN chat_handoff_revisions r ON r.operation_id=op.operation_id
      WHERE op.session_id=? AND op.authority_hash=? AND op.state IN ('saved','compacted','resumed')
      ORDER BY op.created_at DESC, r.version DESC`)
    for (const item of rows.iterate(sessionId, source.authority)) {
      if (!item || typeof item !== 'object' || !('operationId' in item) || typeof item.operationId !== 'string'
          || !('count' in item) || typeof item.count !== 'number' || item.count > source.ids.length || item.count <= source.start
          || !('hash' in item) || item.hash !== source.hash(item.count)
          || !('version' in item) || typeof item.version !== 'number'
          || !('createdAt' in item) || typeof item.createdAt !== 'number'
          || !('text' in item) || typeof item.text !== 'string') continue
      return { operationId: item.operationId, text: item.text, version: item.version, createdAt: item.createdAt, sourceMessageCount: item.count }
    }
  }).deferred()
}
