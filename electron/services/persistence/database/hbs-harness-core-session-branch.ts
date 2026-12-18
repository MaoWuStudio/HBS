// SPDX-License-Identifier: MPL-2.0
import {
  createHarnessSessionBranchSnapshot,
} from '@hongbaoshu/harness-core'
import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  type HbsNewSessionPermissionModeId,
} from '@shared/permissions/permissionProfiles'

import {
  getDb,
  type DbSessionBranchCreateTarget,
  type DbSessionHistoryBranchResult,
} from './app-database'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
  isHbsHarnessCoreSessionProfile,
} from './hbs-harness-core-session-profile'
import {
  readHbsHarnessCoreSessionCommitInDatabase,
} from './hbs-harness-core-session-history-read'
import {
  initializeHbsHarnessCoreBranchSnapshotInDatabase,
  initializeVerifiedSparseCoreBranchInDatabase,
  loadHbsHarnessCoreSnapshotInDatabase,
  readVerifiedSparseCoreBranchSource,
  readVerifiedPackedCoreSnapshot,
} from './hbs-harness-storage'
import {
  assertHarnessSessionTranscriptOwnerInDatabase,
} from './harness-session-transcript-owner'
import {
  initializeNewSessionBaseInfrastructureInDatabase,
} from './new-session-infrastructure'
import {
  stringifyNewSessionMetadata,
} from './new-session-metadata-seeds'
import {
  inspectOrdinaryChatSessionAdmissibilityInDatabase,
} from './ordinary-chat-session-admissibility'
import {
  getSessionHistoryLineageHead,
  initializeSessionHistoryLineageFromHistoryPosition,
  resolveSessionHistoryPrefixBeforeSequence,
} from './session-history-lineage'
import { stripMainReservedSessionMetadata } from './session-metadata-write'
import { ensureHbsHarnessCoreStorageSchema } from './hbs-harness-storage-schema'

export interface HbsHarnessCoreSessionBranchInput {
  readonly sourceSessionId: string
  readonly targetSession: DbSessionBranchCreateTarget
  readonly throughMessageId?: string
  readonly timestamp?: number
  readonly permissionModeSeed?: HbsNewSessionPermissionModeId
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value.trim()
}

function requireTimestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number.`)
  }
  return Math.max(0, Math.floor(value))
}

function withInheritedEnvironmentAttachments(
  sourceMetadata: Record<string, unknown> | null | undefined,
  targetMetadata: Record<string, unknown>,
): Record<string, unknown> {
  if (
    Object.prototype.hasOwnProperty.call(
      targetMetadata,
      HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
    )
    || !sourceMetadata
    || !Object.prototype.hasOwnProperty.call(
      sourceMetadata,
      HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
    )
  ) {
    return targetMetadata
  }
  return {
    ...targetMetadata,
    [HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY]:
      sourceMetadata[HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY],
  }
}

/**
 * Atomically persists a Core-owned session branch. Main owns the target id,
 * title, and timestamps; Core owns the safe transcript/turn/checkpoint prefix;
 * SQLite owns the shared immutable lineage and all product projections.
 */
export function createHbsHarnessCoreSessionBranchThrough(
  input: Readonly<HbsHarnessCoreSessionBranchInput>,
): DbSessionHistoryBranchResult {
  const sourceSessionId = requireIdentifier(input.sourceSessionId, 'sourceSessionId')
  const targetSessionId = requireIdentifier(input.targetSession.id, 'targetSession.id')
  const explicitThroughMessageId = input.throughMessageId === undefined
    ? undefined
    : requireIdentifier(input.throughMessageId, 'throughMessageId')
  if (sourceSessionId === targetSessionId) {
    throw new TypeError('Harness Core branch target must differ from its source.')
  }
  const createdAt = requireTimestamp(input.targetSession.createdAt, 'targetSession.createdAt')
  const updatedAt = Math.max(
    createdAt,
    requireTimestamp(input.targetSession.updatedAt, 'targetSession.updatedAt'),
  )
  const timestamp = input.timestamp === undefined
    ? updatedAt
    : requireTimestamp(input.timestamp, 'timestamp')
  const database = getDb()

  return database.transaction(() => {
    const sourceAdmission = inspectOrdinaryChatSessionAdmissibilityInDatabase(
      database,
      sourceSessionId,
    )
    if (sourceAdmission.status !== 'admissible') {
      throw new Error(`hbs_harness_core_branch_source_${sourceAdmission.status}`)
    }
    if (!isHbsHarnessCoreSessionProfile(sourceAdmission.session.metadata)) {
      throw new Error('hbs_harness_core_branch_source_profile_required')
    }
    assertHarnessSessionTranscriptOwnerInDatabase(database, sourceSessionId, 'core_v1')
    ensureHbsHarnessCoreStorageSchema(database, sourceSessionId, targetSessionId)
    const verifiedSource = readVerifiedSparseCoreBranchSource(database, sourceSessionId, explicitThroughMessageId)
    const packedSource = verifiedSource ? undefined : readVerifiedPackedCoreSnapshot(database, sourceSessionId)
    const sourceSnapshot = verifiedSource ? undefined : packedSource ?? loadHbsHarnessCoreSnapshotInDatabase(database, sourceSessionId)
    if (!verifiedSource && !sourceSnapshot) {
      throw new Error('hbs_harness_core_branch_source_snapshot_missing')
    }
    const targetSnapshot = sourceSnapshot ? createHarnessSessionBranchSnapshot({
      snapshot: sourceSnapshot,
      preserveDeferredMessages: Boolean(packedSource),
      ...(explicitThroughMessageId === undefined
        ? { checkpointRetention: 'through_boundary' as const }
        : {
            boundaryMessageId: explicitThroughMessageId,
            checkpointRetention: 'before_boundary' as const,
          }),
      targetSessionId,
      createdAt,
    }) : undefined
    if (targetSnapshot && (
      targetSnapshot.id !== targetSessionId
      || targetSnapshot.revision !== 0
      || targetSnapshot.createdAt !== createdAt
    )) {
      throw new TypeError('Harness Core branch snapshot identity is invalid.')
    }
    const effectiveBoundaryMessageId = verifiedSource?.throughMessageId ?? targetSnapshot?.messages.at(-1)?.id
    const effectiveBoundary = verifiedSource ? { historySequence: verifiedSource.proof.nextSequence - 1 } : effectiveBoundaryMessageId === undefined
      ? undefined
      : database.prepare(`
          SELECT history_sequence AS historySequence
          FROM messages
          WHERE session_id = ? AND id = ?
        `).get(sourceSessionId, effectiveBoundaryMessageId) as (
          { historySequence: number } | undefined
        )
    if (!effectiveBoundaryMessageId || !effectiveBoundary || !Number.isSafeInteger(effectiveBoundary.historySequence)) {
      throw new Error('hbs_harness_core_branch_boundary_projection_missing')
    }
    const resolvedThroughMessageId = explicitThroughMessageId ?? effectiveBoundaryMessageId

    const sourceLineage = verifiedSource?.proof.position ?? getSessionHistoryLineageHead(database, sourceSessionId)
    const sourcePrefix = verifiedSource ? { position: sourceLineage, replayMessages: [] } : resolveSessionHistoryPrefixBeforeSequence(database, {
      sessionId: sourceSessionId,
      historySequenceExclusive: effectiveBoundary.historySequence + 1,
      verifiedLastSequence: sourceSnapshot!.messages.length,
      copyPackedReplay: Boolean(packedSource),
    })
    const rendererMetadata = stripMainReservedSessionMetadata(
      input.targetSession.metadata ?? null,
    )
    const branchMetadata = withInheritedEnvironmentAttachments(
      sourceAdmission.session.metadata,
      {
        ...(rendererMetadata ?? {}),
        parentSessionId: sourceSessionId,
        branchedFromMessageId: resolvedThroughMessageId,
      },
    )
    const inserted = initializeNewSessionBaseInfrastructureInDatabase(database, {
      id: targetSessionId,
      title: input.targetSession.title,
      createdAt,
      updatedAt,
      metadataJson: stringifyNewSessionMetadata(branchMetadata, {
        permissionMode: input.permissionModeSeed,
        harnessCoreProfile: HBS_HARNESS_CORE_SESSION_PROFILE,
        transcriptOwner: 'core_v1',
      }),
    })
    if (inserted !== 'inserted') {
      throw new Error(`Harness Core branch target "${targetSessionId}" already exists.`)
    }
    initializeSessionHistoryLineageFromHistoryPosition(database, {
      sessionId: targetSessionId,
      historyBase: sourcePrefix.position,
      replayMessages: sourcePrefix.replayMessages,
      replayImageOwners: sourcePrefix.replayImageOwners,
      operation: 'branch_reference',
      originSessionId: sourceSessionId,
      originRolloutId: sourceLineage.rolloutId,
      boundaryMessageId: resolvedThroughMessageId,
      now: timestamp,
    })
    if (verifiedSource) {
      initializeVerifiedSparseCoreBranchInDatabase(database, sourceSessionId, targetSessionId, createdAt, verifiedSource)
    } else {
      initializeHbsHarnessCoreBranchSnapshotInDatabase(
        database,
        targetSnapshot!,
        sourceSnapshot!,
        sourcePrefix.replayMessages.length === 0 ? sourcePrefix.position ?? undefined : undefined,
      )
    }

    return {
      ...readHbsHarnessCoreSessionCommitInDatabase(database, targetSessionId),
      sourceSessionId,
      throughMessageId: resolvedThroughMessageId,
    }
  }).immediate()
}
