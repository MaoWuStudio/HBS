// SPDX-License-Identifier: MPL-2.0
import type {
  ContextCompactionCommandInput,
  ContextCompactionCommandResult,
  ContextCompactionCommandService,
} from '@shared/chat/contextCompactionCommand'

import {
  getDb,
  getSessionById,
} from '../../persistence/database/app-database'
import {
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from '../../persistence/database/harness-session-transcript-owner'
import {
  completeContextCompactionTelemetry,
  failContextCompactionTelemetry,
  startContextCompactionTelemetry,
  type ContextCompactionTelemetryAttempt,
} from './context-compaction-telemetry'
import { compactHbsHarnessCoreSession } from './hbs-harness-core-manual-compaction'

function result(
  status: ContextCompactionCommandResult['status'],
  reason: string,
): ContextCompactionCommandResult {
  return {
    status,
    sourceTokens: 0,
    replacementTokens: 0,
    savedTokens: 0,
    reason,
  }
}

function attachManualCompactionTelemetry(
  commandResult: ContextCompactionCommandResult,
  attempt: ContextCompactionTelemetryAttempt | undefined,
): ContextCompactionCommandResult {
  if (!attempt) return commandResult
  const checkpointStatus = commandResult.status === 'compacted'
    ? 'persisted'
    : commandResult.reason === 'checkpoint_persistence_failed'
      ? 'failed'
      : 'not_attempted'
  const telemetryInput = {
    checkpointStatus,
    segmentId: commandResult.checkpointId,
    tokenStats: {
      inputTokensBefore: commandResult.sourceTokens,
      inputTokensAfter: commandResult.replacementTokens,
      sourceTokens: commandResult.sourceTokens,
      retainedTokens: commandResult.replacementTokens,
    },
  } as const
  const telemetry = commandResult.status === 'failed'
    ? failContextCompactionTelemetry(attempt, {
        ...telemetryInput,
        failureReason: commandResult.reason ?? 'manual_compaction_failed',
      })
    : completeContextCompactionTelemetry(attempt, {
        ...telemetryInput,
        outcome: commandResult.status === 'compacted' ? 'succeeded' : 'skipped',
      })
  return { ...commandResult, telemetry }
}

async function compactCoreOwnedContext(
  input: ContextCompactionCommandInput,
): Promise<ContextCompactionCommandResult> {
  if (!getSessionById(input.sessionId)) return result('failed', 'session_not_found')

  let transcriptOwner
  try {
    transcriptOwner = resolveHarnessSessionTranscriptOwnerInDatabase(
      getDb(),
      input.sessionId,
    )
  } catch {
    return result('failed', 'transcript_owner_unavailable')
  }
  if (transcriptOwner === 'unassigned_v1') {
    return result('not_viable', 'transcript_owner_unassigned')
  }
  if (transcriptOwner === 'legacy') {
    return result('not_viable', 'legacy_transcript_compaction_retired')
  }
  return compactHbsHarnessCoreSession(input)
}

const inFlightSessions = new Set<string>()

export const contextCompactionCommandService: ContextCompactionCommandService = {
  async compactContext(input) {
    const telemetryAttempt = input.mode === 'commit'
      ? startContextCompactionTelemetry('manual')
      : undefined
    const finish = (commandResult: ContextCompactionCommandResult) => (
      attachManualCompactionTelemetry(commandResult, telemetryAttempt)
    )
    if (inFlightSessions.has(input.sessionId)) {
      return finish(result('failed', 'compaction_already_in_progress'))
    }
    inFlightSessions.add(input.sessionId)
    try {
      return finish(await compactCoreOwnedContext(input))
    } finally {
      inFlightSessions.delete(input.sessionId)
    }
  },
}
