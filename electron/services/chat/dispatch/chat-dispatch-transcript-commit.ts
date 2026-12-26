// SPDX-License-Identifier: MPL-2.0
import type { ChatSessionHistoryCommitSource } from '@shared/chat/chatSessionHistoryCommit'
import {
  ensureSessionExists,
  getDb,
  terminalizeInterruptedAssistantTurn,
  type DbSessionHistoryMutationWithSessionResult,
} from '../../persistence/database/app-database'
import {
  commitCanonicalAssistantTurnTerminal,
  type CanonicalAssistantTurnTerminalCommitResult,
} from '../../persistence/database/canonical-assistant-turn-commit'
import {
  admitCanonicalUserTurn,
  CanonicalUserTurnAdmissionError,
  validateCanonicalExistingUserTurn,
} from '../../persistence/database/canonical-user-turn-admission'
import {
  assertHarnessSessionTranscriptOwnerInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
  type HarnessSessionTranscriptOwner,
} from '../../persistence/database/harness-session-transcript-owner'
import { readHbsHarnessCoreTurnHistoryCommit } from '../../persistence/database/hbs-harness-core-session-history-read'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { projectProviderPromptImagesFromAttachments } from '../../providers/assets/provider-prompt-image'
import { markChatDispatchTerminalProjection, readMetadataString } from './chat-dispatch-support'
import { readAdmittedChatTurnMetadata, resolveAdmittedChatTurnTimestamp } from './chat-active-turn-projection'
import { createHbsHarnessCoreTurnId } from '../../harness/sessions/harness-turn-id'
import {
  assertAdmittedChatCoreTurnStartedAllowed,
  type AdmittedChatTranscriptLifecycle,
} from './chat-dispatch-transcript-lifecycle'
import { ChatSessionTranscriptOwnerUnavailableError } from '../history/chat-session-transcript-owner-admission'
import {
  type ChatDispatchEntry,
  type ChatDispatchResult,
  resolveChatDispatchAdmission,
  revokeChatDispatchEntryRuntimeAuthority,
} from './chat-dispatch-entry'

type EmitSessionHistoryCommit = (
  source: ChatSessionHistoryCommitSource,
  mutation: DbSessionHistoryMutationWithSessionResult,
) => void

function ensureChatSession(
  sessionId: string,
  content: string,
  permissionModeSeed: 'request' | 'approve_for_me',
) {
  const now = Date.now()
  const normalized = content.trim()
  ensureSessionExists({
    id: sessionId,
    title: normalized ? normalized.slice(0, 40) + (normalized.length > 40 ? '...' : '') : '新对话',
    createdAt: now,
    updatedAt: now,
    permissionModeSeed,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
}

function createCoreTerminalNotCommittedError(entry: ChatDispatchEntry): Error {
  const cause = entry.coreTerminalFailureCause
  if (cause instanceof Error) return cause
  return cause === undefined
    ? new Error('hbs_harness_core_terminal_not_committed')
    : new Error('hbs_harness_core_terminal_not_committed', { cause })
}

export function commitStoppedChatDispatchEntry(
  sessionId: string,
  entry: ChatDispatchEntry,
  requireCoreTerminal = true,
): void {
  if (entry.stopMutation || entry.terminalPersistenceBlocked) return
  if (entry.transcriptWriter === 'harness_core') {
    if (!entry.userDurablyCommitted) return
    if (!entry.coreTerminalCommitted || !entry.coreTerminalMutation) {
      if (requireCoreTerminal) {
        throw createCoreTerminalNotCommittedError(entry)
      }
      return
    }
    if (!entry.coreTerminalHistoryEmitted) {
      entry.stopMutation = entry.coreTerminalMutation
    }
    return
  }
  if (entry.transcriptWriter !== 'legacy') return
  const projection = entry.turnProjection
  if (
    !projection.providerStreamStarted
    || !projection.terminalPersistenceEligible
    || !projection.assistantMessageId
  ) return
  assertAdmittedLegacySessionTranscriptOwner(sessionId, entry)
  entry.stopMutation = terminalizeInterruptedAssistantTurn({
    sessionId,
    assistantMessageId: projection.assistantMessageId,
    ...(entry.requestId ? { requestId: entry.requestId } : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    content: projection.responseText,
    ...(projection.thinkingText ? { thinking: projection.thinkingText } : {}),
    timestamp: resolveAdmittedChatTurnTimestamp(projection),
    backendType: projection.backendType ?? null,
    modelId: projection.modelId ?? null,
    modelLabel: projection.modelLabel ?? null,
    providerLabel: projection.providerLabel ?? null,
    segments: projection.segments,
    toolCalls: projection.toolCalls,
  }) ?? undefined
}

export function readAdmittedCoreTurnHistory(
  sessionId: string,
  entry: ChatDispatchEntry,
  expectedStatus: 'running' | 'completed' | 'failed' | 'cancelled',
): DbSessionHistoryMutationWithSessionResult {
  const inputMessageId = entry.userMessageId
  const assistantMessageId = entry.turnProjection.assistantMessageId
  if (!inputMessageId || !assistantMessageId) {
    throw new Error('hbs_harness_core_turn_identity_missing')
  }
  return readHbsHarnessCoreTurnHistoryCommit({
    sessionId,
    turnId: createHbsHarnessCoreTurnId(assistantMessageId),
    inputMessageId,
    assistantMessageId,
    expectedStatus,
  })
}

function createPendingAdmittedUserTurn(
  entry: ChatDispatchEntry,
): AdmittedChatTranscriptLifecycle['pendingUserTurn'] {
  const admission = entry.userTurnAdmission
  if (entry.rendererUserTurnClaim === 'new' && !admission) {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
  }
  if (!admission) return undefined
  if (
    entry.userMessageId !== admission.messageId
    || entry.params.rawUserContent !== admission.displayContent
  ) {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
  }
  return Object.freeze({
    messageId: admission.messageId,
    displayContent: admission.displayContent,
    modelContent: entry.params.content,
    quotes: admission.quotes,
    images: Object.freeze(projectProviderPromptImagesFromAttachments(admission.attachments)),
    attachments: admission.attachments,
    hasUnsupportedAttachments: admission.attachments.some((attachment) => (
      attachment.type !== 'image'
    )),
  })
}

export function createAdmittedChatTranscriptLifecycle(
  sessionId: string,
  entry: ChatDispatchEntry,
  observedOwner: HarnessSessionTranscriptOwner,
  emitSessionHistoryCommit: EmitSessionHistoryCommit,
): AdmittedChatTranscriptLifecycle {
  const pendingUserTurn = createPendingAdmittedUserTurn(entry)
  return {
    observedOwner,
    pendingUserTurn,
    get selectedWriter() {
      return entry.transcriptWriter
    },
    get coreTerminalCommitted() {
      return entry.coreTerminalCommitted
    },
    selectLegacyWriter() {
      if (entry.transcriptWriter === 'legacy') return
      if (entry.transcriptWriter === 'harness_core' || observedOwner === 'core_v1') {
        throw new ChatSessionTranscriptOwnerUnavailableError()
      }
      commitCanonicalUserTurnEntry(sessionId, entry, emitSessionHistoryCommit)
      entry.sessionTranscriptOwner = 'legacy'
      entry.transcriptWriter = 'legacy'
      entry.userDurablyCommitted = true
      assertAdmittedLegacySessionTranscriptOwner(sessionId, entry)
      resolveChatDispatchAdmission(entry, { ok: true })
    },
    acceptCoreTurnStarted(event) {
      assertAdmittedChatCoreTurnStartedAllowed({
        observedOwner,
        selectedWriter: entry.transcriptWriter,
      })
      const assistantMessageId = entry.turnProjection.assistantMessageId
      const inputMessageId = entry.userMessageId
      if (
        !assistantMessageId
        || !inputMessageId
        || event.sessionId !== sessionId
        || event.turnId !== createHbsHarnessCoreTurnId(assistantMessageId)
        || event.inputMessage.id !== inputMessageId
        || event.inputMessage.role !== 'user'
      ) {
        throw new Error('hbs_harness_core_turn_started_identity_mismatch')
      }
      if (
        entry.transcriptWriter === 'harness_core'
        && entry.userDurablyCommitted
        && entry.admissionSettled
      ) return
      // Core emits turn_started only after its storage adapter has atomically
      // claimed the session and saved the user/running turn. Record that durable
      // boundary before the Renderer history projection: a projection/read
      // failure is post-admission and must take the fail-closed recovery path.
      entry.sessionTranscriptOwner = 'core_v1'
      entry.transcriptWriter = 'harness_core'
      entry.userDurablyCommitted = true
      entry.userTurnAdmission = undefined
      const mutation = readAdmittedCoreTurnHistory(sessionId, entry, 'running')
      emitSessionHistoryCommit('chat_user_admission', mutation)
      resolveChatDispatchAdmission(entry, { ok: true })
    },
    acceptCoreTurnTerminal(event) {
      if (entry.terminalPersistenceBlocked) {
        throw new Error('hbs_harness_core_terminal_persistence_blocked')
      }
      if (entry.transcriptWriter !== 'harness_core' || !entry.userDurablyCommitted) {
        throw new Error('hbs_harness_core_terminal_without_admission')
      }
      const assistantMessageId = entry.turnProjection.assistantMessageId
      if (
        !assistantMessageId
        || event.sessionId !== sessionId
        || event.turnId !== createHbsHarnessCoreTurnId(assistantMessageId)
        || event.session.id !== sessionId
      ) {
        throw new Error('hbs_harness_core_terminal_identity_mismatch')
      }
      const expectedStatus = event.type === 'turn_completed'
        ? 'completed' as const
        : event.type === 'turn_failed'
          ? 'failed' as const
          : 'cancelled' as const
      const mutation = readAdmittedCoreTurnHistory(sessionId, entry, expectedStatus)
      if (entry.coreTerminalCommitted) return
      entry.coreTerminalCommitted = true
      entry.coreTerminalMutation = mutation
      entry.committedTerminalStatus = expectedStatus
      if (entry.stopRequested) {
        entry.stopMutation = mutation
        if (entry.scopedControlStop) {
          entry.coreTerminalHistoryEmitted = true
          emitSessionHistoryCommit('chat_assistant_terminal', mutation)
        }
        // Core has already committed this exact terminal. Only now may Main
        // retire the generation that authorized the durable Core writer.
        revokeChatDispatchEntryRuntimeAuthority(entry, 'chat_generation_stopped')
      } else {
        entry.coreTerminalHistoryEmitted = true
        emitSessionHistoryCommit('chat_assistant_terminal', mutation)
      }
    },
  }
}

export function commitOrdinaryAssistantTerminal(
  sessionId: string,
  entry: ChatDispatchEntry,
  result: ChatDispatchResult,
  emitSessionHistoryCommit: EmitSessionHistoryCommit,
): CanonicalAssistantTurnTerminalCommitResult | undefined {
  if (entry.transcriptWriter === 'harness_core') {
    if (
      !entry.userDurablyCommitted
      || !entry.coreTerminalCommitted
      || !entry.coreTerminalMutation
    ) {
      throw createCoreTerminalNotCommittedError(entry)
    }
    return undefined
  }
  if (entry.transcriptWriter !== 'legacy') return undefined
  const projection = entry.turnProjection
  if (
    entry.terminalPersistenceBlocked
    || entry.stopMutation
    || entry.continuationMessageId
    || !projection.terminalPersistenceEligible
    || !projection.assistantMessageId
  ) return undefined
  assertAdmittedLegacySessionTranscriptOwner(sessionId, entry)
  const resultRecord = result as unknown as Record<string, unknown>
  const errorCode = readMetadataString(resultRecord.errorCode)
  const errorMessage = readMetadataString(resultRecord.errorMessage, 4_096)
  const settlement = result.ok
    ? 'normal' as const
    : errorCode === 'chat_session_dispatch_cancelled'
      ? 'cancel' as const
      : 'error' as const
  const metadata = {
    ...readAdmittedChatTurnMetadata(projection),
    ...(projection.finishReason ? { finishReason: projection.finishReason } : {}),
  }
  const settledAt = resolveAdmittedChatTurnTimestamp(projection)
  const mutation = commitCanonicalAssistantTurnTerminal({
    sessionId,
    assistantMessageId: projection.assistantMessageId,
    settlement,
    content: projection.responseText,
    thinking: projection.thinkingText || null,
    timestamp: settledAt,
    ...(entry.requestId ? { requestId: entry.requestId } : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    ...(errorCode ? { reason: errorCode } : {}),
    backendType: projection.backendType ?? null,
    modelId: projection.modelId ?? null,
    modelLabel: projection.modelLabel ?? null,
    providerLabel: projection.providerLabel ?? null,
    agentName: null,
    segments: projection.segments,
    toolCalls: projection.toolCalls,
    metadata,
    ...(settlement === 'error'
      ? {
          turnError: {
            source: 'bridge',
            code: errorCode ?? 'internal_error',
            message: errorMessage ?? 'The provider dispatch failed.',
            occurredAt: settledAt,
            ...(resultRecord.recoveryPolicy && typeof resultRecord.recoveryPolicy === 'object'
              ? { recoveryPolicy: resultRecord.recoveryPolicy }
              : {}),
            ...(resultRecord.continuationDecision
              && typeof resultRecord.continuationDecision === 'object'
              ? { continuationDecision: resultRecord.continuationDecision }
              : {}),
          },
        }
      : {}),
  })
  emitSessionHistoryCommit('chat_assistant_terminal', mutation)
  entry.committedTerminalStatus = settlement === 'normal' ? 'completed' : settlement === 'cancel' ? 'cancelled' : 'failed'
  if (!result.ok) markChatDispatchTerminalProjection(result, true)
  return mutation
}

export function observeChatSessionTranscriptOwner(
  sessionId: string,
  entry: ChatDispatchEntry,
): HarnessSessionTranscriptOwner {
  ensureChatSession(
    sessionId,
    '',
    entry.permissionSelection.status === 'ready'
      && entry.permissionSelection.selection.modeId === 'approve_for_me'
      ? 'approve_for_me'
      : 'request',
  )
  let owner: HarnessSessionTranscriptOwner
  try {
    owner = resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)
  } catch {
    throw new ChatSessionTranscriptOwnerUnavailableError()
  }
  if (owner !== 'legacy' && owner !== 'unassigned_v1' && owner !== 'core_v1') {
    throw new ChatSessionTranscriptOwnerUnavailableError()
  }
  return owner
}

function assertAdmittedLegacySessionTranscriptOwner(
  sessionId: string,
  entry: ChatDispatchEntry,
): void {
  if (entry.sessionTranscriptOwner !== 'legacy') {
    throw new ChatSessionTranscriptOwnerUnavailableError()
  }
  try {
    assertHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId, 'legacy')
  } catch {
    throw new ChatSessionTranscriptOwnerUnavailableError()
  }
}

function commitCanonicalUserTurnEntry(
  sessionId: string,
  entry: ChatDispatchEntry,
  emitSessionHistoryCommit: EmitSessionHistoryCommit,
): void {
  const admission = entry.userTurnAdmission
  if (entry.rendererUserTurnClaim === 'existing') {
    if (
      admission
      || !entry.userMessageId
      || typeof entry.params.rawUserContent !== 'string'
    ) {
      throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
    }
    validateCanonicalExistingUserTurn({
      sessionId,
      messageId: entry.userMessageId,
      displayContent: entry.params.rawUserContent,
      modelContent: entry.params.content,
    })
    return
  }
  if (entry.rendererUserTurnClaim === 'new' && !admission) {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
  }
  if (!admission) return
  if (
    entry.userMessageId !== admission.messageId
    || entry.params.rawUserContent !== admission.displayContent
  ) {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
  }
  const mutation = admitCanonicalUserTurn({
    sessionId,
    messageId: admission.messageId,
    displayContent: admission.displayContent,
    modelContent: entry.params.content,
    attachments: admission.attachments,
    quotes: admission.quotes,
    ...(entry.params.capturedContext
      ? { capturedContext: entry.params.capturedContext }
      : {}),
  })
  entry.userTurnAdmission = undefined
  emitSessionHistoryCommit('chat_user_admission', mutation)
}
