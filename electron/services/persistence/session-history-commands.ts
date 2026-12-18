// SPDX-License-Identifier: MPL-2.0
import type { CreateSessionBranchCommandRequest } from '@shared/chat/sessionHostCommands'
import { loadConfig } from '../config/config-store'
import { permissionDefaultsWorkspaceId, resolveScopedPermissionDefaults } from '../config/scoped-permission-defaults'
import { tryAcquireMainSessionOperation } from '../session-operations/main-session-operation-admission'
import {
  editSessionUserMessageAndTruncate,
  getDb,
  truncateSessionMessagesFrom,
} from './database/app-database'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from './database/ordinary-chat-session-admissibility'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './database/harness-session-transcript-owner'
import {
  editHbsHarnessCoreSessionUserMessageAndTruncate,
  truncateHbsHarnessCoreSessionMessagesFrom,
} from './database/hbs-harness-core-history-operations'
import { createHbsHarnessCoreSessionBranchThrough } from './database/hbs-harness-core-session-branch'
import { createMainOwnedSessionBranch } from './main-owned-session-service'

const writers = {
  core_v1: {
    edit: editHbsHarnessCoreSessionUserMessageAndTruncate,
    truncate: truncateHbsHarnessCoreSessionMessagesFrom,
    branch: { persist: createHbsHarnessCoreSessionBranchThrough },
  },
  legacy: {
    edit: editSessionUserMessageAndTruncate,
    truncate: truncateSessionMessagesFrom,
    branch: {},
  },
}

/** Resolve the owner under the same operation lease that protects the entire mutation. */
function acquireHistory(rawId: string) {
  const sessionId = rawId.trim()
  const admission = tryAcquireMainSessionOperation({ sessionId, owner: 'history_mutation' })
  if (!admission.ok) throw new Error('session_operation_in_progress')
  try {
    const db = getDb()
    return db.transaction(() => {
      const source = inspectOrdinaryChatSessionAdmissibilityInDatabase(db, sessionId)
      if (source.status === 'missing') throw new Error('session_not_found')
      if (source.status === 'trashed') throw new Error('session_trashed')
      if (source.status === 'selection_ai_reserved') throw new Error('selection_ai_persisted_run_renderer_mutation_forbidden')
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(db, sessionId)
      if (owner === 'unassigned_v1') throw new Error('session_history_mutation_requires_initialized_transcript')
      return { sessionId, metadata: source.session.metadata, writer: writers[owner], lease: admission.lease }
    })()
  } catch (error) {
    admission.lease.release()
    throw error
  }
}

type Writer = typeof writers[keyof typeof writers]

async function rewrite<T>(rawId: string, mutation: (writer: Writer, sessionId: string) => T | Promise<T>): Promise<T> {
  const { writer, lease, sessionId } = acquireHistory(rawId)
  try {
    return await mutation(writer, sessionId)
  } finally {
    lease.release()
  }
}

export function editHistoryMessage(request: Parameters<typeof editSessionUserMessageAndTruncate>[0]) {
  return rewrite(request.sessionId, (writer, sessionId) => writer.edit({ ...request, sessionId }))
}

export function truncateHistory(request: Parameters<typeof truncateSessionMessagesFrom>[0]) {
  return rewrite(request.sessionId, (writer, sessionId) => writer.truncate({ ...request, sessionId }))
}

export function branchHistory(request: CreateSessionBranchCommandRequest,
  validateCandidate?: (sessionId: string, messageId: string | undefined, candidateId: string) => void) {
  const { writer, lease, sessionId, metadata } = acquireHistory(request.sourceSessionId)
  try {
    const { predictionCandidateId, ...intent } = request
    if (predictionCandidateId) {
      if (!validateCandidate) throw new Error('prediction_branch_unavailable')
      validateCandidate(sessionId, request.throughMessageId, predictionCandidateId)
    }
    const config = loadConfig()
    const workspaceId = permissionDefaultsWorkspaceId(config, {
      ...metadata,
      ...request.initialMetadata,
    })
    return createMainOwnedSessionBranch({ ...intent, sourceSessionId: sessionId }, {
      permissionModeSeed: resolveScopedPermissionDefaults(config, workspaceId).newSessionPermissionMode,
      ...writer.branch,
    })
  } finally {
    lease.release()
  }
}
