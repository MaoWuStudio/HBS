// SPDX-License-Identifier: MPL-2.0
import { recordCommittedCoreSave } from './hbs-harness-storage-schema'
import {
  planHarnessSessionEditAndResend,
  planHarnessSessionRegenerate,
  planHarnessSessionRevert,
  type HarnessMessage,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'

import {
  type DbSessionHistoryMutationResult,
  type DbSessionHistoryTruncateResult,
  getDb,
} from './app-database'
import {
  createHbsHarnessCoreUserMetadata,
  readHbsHarnessCorePresentation,
} from './hbs-harness-core-presentation'
import {
  readHbsHarnessCoreSessionCommitInDatabase,
} from './hbs-harness-core-session-history-read'
import {
  HbsHarnessStorage,
  readCoreHistoryRewriteSource,
} from './hbs-harness-storage'
import { revokeMainSessionRuntimeAuthority } from '../session-runtime-authority-lifecycle'
import { serializeReplayUserAttachments } from './hbs-harness-message-codec'
import { buildHbsUserTurnAttachmentManifest } from './hbs-user-file-attachments'

function commitHistoryMutation<T>(work: () => T): T {
  const database = getDb()
  const outermost = !database.inTransaction
  const result = database.transaction(work).immediate()
  if (outermost) recordCommittedCoreSave(database)
  return result
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value.trim()
}

function loadCoreSnapshot(sessionId: string): HarnessSessionSnapshot {
  const database = getDb()
  const snapshot = readCoreHistoryRewriteSource(database, sessionId)
  if (!snapshot) throw new Error('hbs_harness_core_history_session_uninitialized')
  return snapshot
}

function mutationTimestamp(value: unknown, snapshot: HarnessSessionSnapshot): number {
  const requested = typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : Date.now()
  return Math.max(snapshot.updatedAt, requested)
}

function mutationResult(sessionId: string): DbSessionHistoryMutationResult {
  const database = getDb()
  const readModel = readHbsHarnessCoreSessionCommitInDatabase(database, sessionId)
  return {
    sessionId,
    messageCount: readModel.messageCount,
    historyRevision: readModel.historyRevision,
    messagePage: readModel.messagePage,
  }
}

function createHistoryMutationStorage(): HbsHarnessStorage {
  return new HbsHarnessStorage({
    resolveDatabase: getDb,
    saveOperationOwner: 'history_mutation',
  })
}

function requireUserMessage(
  snapshot: HarnessSessionSnapshot,
  messageId: string,
): HarnessMessage {
  const message = snapshot.messages.find((candidate) => candidate.id === messageId)
  if (!message || message.role !== 'user') {
    throw new Error(`Message "${messageId}" is not an editable Core user message.`)
  }
  return message
}

function createEditedUserReplacement(
  message: HarnessMessage,
  displayContent: string,
): HarnessMessage | undefined {
  const modelContent = message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
  const presentation = readHbsHarnessCorePresentation(message.metadata)
  const previousDisplayContent = presentation?.role === 'user'
    ? presentation.displayContent ?? modelContent
    : modelContent
  if (displayContent === previousDisplayContent) return undefined
  const images = message.content.filter((part) => part.type === 'image')
  const attachmentManifest = buildHbsUserTurnAttachmentManifest(
    presentation?.userMessageId ?? message.id,
    message.metadata,
    images,
  )
  if (!displayContent && images.length === 0 && !attachmentManifest) {
    throw new Error('Edited user message content cannot be empty.')
  }
  const presentationMetadata = createHbsHarnessCoreUserMetadata({
    displayContent,
    ...(presentation?.requestId === undefined
      ? {} : { requestId: presentation.requestId }),
    userMessageId: presentation?.userMessageId ?? message.id,
  })
  return Object.freeze({
    ...message,
    content: Object.freeze([
      Object.freeze({ type: 'text' as const, text: displayContent }),
      ...(attachmentManifest ? [Object.freeze({ type: 'text' as const, text: attachmentManifest })] : []),
      ...images,
    ]),
    metadata: Object.freeze({
      ...(message.metadata ?? {}),
      ...presentationMetadata,
    }),
  })
}

/** Core-owned equivalent of the legacy edit/resend history mutation. */
export async function editHbsHarnessCoreSessionUserMessageAndTruncate(input: {
  sessionId: string
  messageId: string
  content: string
  timestamp?: number
}): Promise<DbSessionHistoryMutationResult> {
  const sessionId = requireIdentifier(input.sessionId, 'sessionId')
  const messageId = requireIdentifier(input.messageId, 'messageId')
  if (typeof input.content !== 'string') {
    throw new TypeError('content must be a string.')
  }
  const content = input.content.trim()
  return commitHistoryMutation(() => {
    const source = loadCoreSnapshot(sessionId)
    const user = requireUserMessage(source, messageId)
    const signal = new AbortController().signal
    const plan = planHarnessSessionEditAndResend({
      snapshot: source,
      boundaryMessageId: messageId,
      updatedAt: mutationTimestamp(input.timestamp, source),
      signal,
      ...(() => {
        const replacementMessage = createEditedUserReplacement(user, content)
        return replacementMessage === undefined ? {} : { replacementMessage }
      })(),
    })
    revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
    createHistoryMutationStorage().rewriteSessionHistoryTransaction(plan, source)
    return mutationResult(sessionId)
  })
}

function projectReplayUser(
  snapshot: HarnessSessionSnapshot,
): Readonly<{
  id: string
  content: string
  modelContent?: string
  attachments: string | null
}> {
  const user = snapshot.messages.at(-1)
  if (!user || user.role !== 'user') {
    throw new Error('Core regenerate plan has no replayable user tail.')
  }
  const modelContent = user.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
  const presentation = readHbsHarnessCorePresentation(user.metadata)
  const content = presentation?.role === 'user'
    ? presentation.displayContent ?? modelContent
    : modelContent
  return Object.freeze({
    id: user.id,
    content,
    attachments: serializeReplayUserAttachments(user),
    ...(modelContent ? { modelContent } : {}),
  })
}

/** Core-owned equivalent of delete-from-here and regenerate preparation. */
export async function truncateHbsHarnessCoreSessionMessagesFrom(input: {
  sessionId: string
  messageId: string
  timestamp?: number
  prepareReplayUser?: boolean
}): Promise<DbSessionHistoryTruncateResult> {
  const sessionId = requireIdentifier(input.sessionId, 'sessionId')
  const messageId = requireIdentifier(input.messageId, 'messageId')
  return commitHistoryMutation(() => {
    const source = loadCoreSnapshot(sessionId)
    const signal = new AbortController().signal
    const planInput = {
      snapshot: source,
      boundaryMessageId: messageId,
      updatedAt: mutationTimestamp(input.timestamp, source),
      signal,
    }
    const plan = input.prepareReplayUser
      ? planHarnessSessionRegenerate(planInput)
      : planHarnessSessionRevert(planInput)
    const replayUser = input.prepareReplayUser
      ? projectReplayUser(plan.snapshot)
      : undefined
    revokeMainSessionRuntimeAuthority(sessionId, 'messages_cleared')
    createHistoryMutationStorage().rewriteSessionHistoryTransaction(plan, source)
    const result = mutationResult(sessionId)
    return replayUser ? { ...result, replayUser } : result
  })
}
