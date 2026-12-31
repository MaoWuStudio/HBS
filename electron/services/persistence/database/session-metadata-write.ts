// SPDX-License-Identifier: MPL-2.0
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { GEMINI_RESPONSE_RECORDING_METADATA_KEY } from '@shared/providers/providerResponseRecording'

import {
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
} from '@shared/permissions/permissionProfiles'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'
import { RUNTIME_TURN_CHECKPOINT_METADATA_KEY } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import { SESSION_EXECUTION_ROUTE_AUTHORITY_METADATA_KEYS } from '@shared/runtime/sessionExecutionRoute'
import {
  CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY,
} from '@shared/runtime/context/contextCompactionTriggerStateMetadata'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  decodeStoredSessionMetadata,
  primeTranscriptOwnerSchema,
  validateStoredTranscriptOwnerForMetadataWrite,
  prepareHarnessSessionMetadataWriteInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './harness-session-transcript-owner'
import { HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY } from './hbs-harness-core-session-profile'
import { parseMetadata } from './startup-interrupted-message-recovery'
import { CONVERSATION_CONTEXT_POLICY_KEY } from '@shared/chat/conversationContextPolicy'
import { SESSION_PROMPT_CACHE_KEY } from '@shared/chat/sessionPromptCache'

export const MAIN_PROTECTED_SESSION_METADATA_KEYS = Object.freeze([
  GEMINI_RESPONSE_RECORDING_METADATA_KEY,
  CONVERSATION_CONTEXT_POLICY_KEY,
  SESSION_PROMPT_CACHE_KEY,
  AGENT_TASK_METADATA_KEY,
  HBS_SESSION_ENVIRONMENT_ATTACHMENTS_METADATA_KEY,
  HBS_SESSION_PERMISSION_MODE_SEED_METADATA_KEY,
  HBS_SESSION_PERMISSION_PROFILE_METADATA_KEY,
  'capabilityBrokerState',
  'sessionProfile',
  'workspaceContext',
  'specialistId',
  'extensionInstallationId',
  'extensionPackageId',
  'extensionSessionKey',
  'extensionAgentAppId',
  'extensionAgentOwner',
  'extensionAgentScope',
  'extensionModelScope',
  'extensionBackground',
  'extensionRoleInstructions',
  'extensionPromptModules',
  'extensionSessionProfileId',
  'extensionSessionTags',
  'extensionEnvelopeMode',
  'extensionSkills',
  'extensionAllowedMcpTools',
  'extensionMcpServers',
  'extensionAllowWebSearch',
  'secretaryBackground',
  'hbsHarnessCoreToolPrefixV1',
  'hbsHarnessCoreToolPrefixCaptureV1',
  'hbsLiveLeanToolDisclosureV1',
  'permissionWorkspaceRootIds',
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
  RUNTIME_TURN_CHECKPOINT_METADATA_KEY,
  CONTEXT_COMPACTION_TRIGGER_STATE_METADATA_KEY,
  HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
  PROVISIONAL_SESSION_METADATA_KEY,
  SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
  ...SESSION_EXECUTION_ROUTE_AUTHORITY_METADATA_KEYS,
])

export interface MainSessionMetadataFieldPatch {
  readonly set?: Readonly<Record<string, unknown>>
  readonly remove?: readonly string[]
  readonly updatedAt?: number
}

export interface MainSessionMetadataFieldPatchOptions {
  /** Assign activity time under the write lock, after any queue or lock wait. */
  readonly touchUpdatedAt?: boolean
  readonly assertCurrentMetadata?: (
    metadata: Readonly<Record<string, unknown>> | null,
  ) => void
  readonly assertNextMetadata?: (
    metadata: Readonly<Record<string, unknown>> | null,
  ) => void
}

export interface MainSessionMetadataFieldPatchResult {
  readonly updatedAt: number
  readonly metadata: Record<string, unknown> | null
}

/**
 * Applies Main-owned field intent to the latest row inside one transaction.
 * Unlike a full metadata replacement, unrelated authority fields cannot be
 * lost through a stale snapshot.
 */
export function patchMainSessionMetadataFieldsInDatabase(
  database: Database.Database,
  sessionId: string,
  patch: Readonly<MainSessionMetadataFieldPatch>,
  options: Readonly<MainSessionMetadataFieldPatchOptions> = {},
): MainSessionMetadataFieldPatchResult {
  const set = patch.set ?? {}
  const remove = patch.remove ?? []
  if (patch.updatedAt !== undefined && (
    !Number.isSafeInteger(patch.updatedAt)
    || patch.updatedAt < 0
  )) {
    throw new TypeError('main_session_metadata_patch_timestamp_invalid')
  }

  primeTranscriptOwnerSchema(database)
  return database.transaction((): MainSessionMetadataFieldPatchResult => {
    const row = database.prepare(`
      SELECT metadata, updated_at AS updatedAt, total_changes() AS generation
      FROM sessions WHERE id = ?
    `).get(sessionId) as { metadata: string | null; updatedAt: number; generation: number } | undefined
    if (!row) throw new Error('session_not_found')
    const current = decodeStoredSessionMetadata(row.metadata)
    validateStoredTranscriptOwnerForMetadataWrite(database, sessionId, current)
    const storedOwner = current?.[HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]
    if (storedOwner && typeof storedOwner === 'object') Object.freeze(storedOwner)
    if (current) Object.freeze(current)
    options.assertCurrentMetadata?.(current)
    const fields = { ...set }
    delete fields[HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]

    // Canonicalize only incoming values. JSON read from storage is already plain
    // data. An executable top-level toJSON must never replace the stored owner.
    let canonical: Record<string, unknown>
    try {
      if (typeof fields.toJSON === 'function') throw new Error('metadata_serialized_without_owner')
      canonical = Object.values(fields).every(value => value === null || typeof value === 'string'
        || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)))
        ? fields : JSON.parse(JSON.stringify(fields)) as Record<string, unknown>
    } catch (cause) {
      throw new Error('harness_session_transcript_owner_metadata_serialize_failed', { cause })
    }
    const next = { ...current, ...canonical }
    const touched = new Set([...Object.keys(fields), ...remove])
    touched.delete(HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY)
    for (const key of Object.keys(fields)) if (!Object.hasOwn(canonical, key)) delete next[key]
    for (const key of remove) if (key !== HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY) delete next[key]
    const metadata = Object.keys(next).length ? next : null
    if (options.assertNextMetadata && metadata) Object.freeze(metadata)
    options.assertNextMetadata?.(metadata)
    const changed = [...touched].some(key => Object.hasOwn(current ?? {}, key) !== Object.hasOwn(next, key)
      || !isDeepStrictEqual(current?.[key], next[key]))
    const updatedAt = patch.updatedAt ?? (options.touchUpdatedAt ? Math.max(row.updatedAt, Date.now()) : row.updatedAt)
    const assignments: string[] = []
    const values: Array<string | number | null> = []
    if (changed) {
      assignments.push('metadata = ?')
      values.push(metadata === null ? null : JSON.stringify(metadata))
    }
    if (updatedAt !== row.updatedAt) {
      assignments.push('updated_at = ?')
      values.push(updatedAt)
    }
    if (assignments.length) {
      // BEGIN IMMEDIATE excludes other writers. Fence synchronous re-entry (for
      // example from a field serializer) without comparing overflow pages.
      const update = `UPDATE sessions SET ${assignments.join(', ')} WHERE id = ?`
      const updated = database.prepare(update + ' AND total_changes() = ?').run(...values, sessionId, row.generation)
      if (updated.changes !== 1) {
        // A reentrant write elsewhere is compatible if this exact source and
        // its ownership evidence still agree. Only this rare path binds the bytes.
        const generation = database.prepare('SELECT total_changes()').pluck().get()
        if (generation === row.generation) throw new Error('harness_session_metadata_write_conflict')
        validateStoredTranscriptOwnerForMetadataWrite(database, sessionId, current)
        const retried = database.prepare(update + ' AND metadata IS ? AND updated_at = ?')
          .run(...values, sessionId, row.metadata, row.updatedAt)
        if (retried.changes !== 1) throw new Error('harness_session_metadata_write_conflict')
      }
    } else if (database.prepare('SELECT total_changes()').pluck().get() !== row.generation) {
      const unchanged = database.prepare('SELECT 1 FROM sessions WHERE id = ? AND metadata IS ? AND updated_at = ?')
        .get(sessionId, row.metadata, row.updatedAt)
      if (!unchanged) throw new Error('harness_session_metadata_write_conflict')
      validateStoredTranscriptOwnerForMetadataWrite(database, sessionId, current)
    }
    const committed = changed ? metadata : current
    return Object.freeze({ updatedAt, metadata: committed ? { ...committed } : null })
  }).immediate()
}

/** Removes every Main-owned key before Renderer metadata crosses into storage. */
export function stripMainReservedSessionMetadata(
  input: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!input) return null
  const next = { ...input }
  for (const key of MAIN_PROTECTED_SESSION_METADATA_KEYS) delete next[key]
  return Object.keys(next).length > 0 ? next : null
}

export function preserveMainReservedSessionMetadataInDatabase(
  database: Database.Database,
  sessionId: string,
  input: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (input === undefined) return undefined
  let next = stripMainReservedSessionMetadata(input ?? null)
  const row = database.prepare('SELECT metadata FROM sessions WHERE id = ?')
    .get(sessionId) as { metadata?: string | null } | undefined
  const existing = parseMetadata(row?.metadata)
  for (const key of MAIN_PROTECTED_SESSION_METADATA_KEYS) {
    if (existing && Object.prototype.hasOwnProperty.call(existing, key)) {
      next = { ...(next ?? {}), [key]: existing[key] }
    }
  }
  return next
}

export function updateSessionMetadataInDatabase(
  database: Database.Database,
  id: string,
  updates: Readonly<{
    updatedAt?: number
    messageCount?: number
    metadata?: Record<string, unknown> | null
  }>,
): void {
  if (updates.updatedAt === undefined
      && updates.messageCount === undefined
      && updates.metadata === undefined) return

  database.transaction(() => {
    const assignments: string[] = []
    const values: Array<number | string | null> = []
    let expectedRawMetadata: string | null | undefined
    let admittedOwner: ReturnType<
      typeof resolveHarnessSessionTranscriptOwnerInDatabase
    > | undefined

    if (updates.updatedAt !== undefined) {
      assignments.push('updated_at = ?')
      values.push(updates.updatedAt)
    }
    if (updates.messageCount !== undefined) {
      assignments.push('message_count = ?')
      values.push(updates.messageCount)
    }
    if (updates.metadata !== undefined) {
      const prepared = prepareHarnessSessionMetadataWriteInDatabase(
        database,
        id,
        updates.metadata,
        MAIN_PROTECTED_SESSION_METADATA_KEYS,
      )
      assignments.push('metadata = ?')
      values.push(prepared.metadataJson)
      expectedRawMetadata = prepared.expectedRawMetadata
      admittedOwner = prepared.owner
    }
    if (updates.messageCount !== undefined) {
      admittedOwner ??= resolveHarnessSessionTranscriptOwnerInDatabase(database, id)
      if (admittedOwner === 'core_v1') {
        throw new Error('harness_session_transcript_owner_mismatch:legacy:core_v1')
      }
      if (admittedOwner === 'unassigned_v1') {
        assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, id)
        if (updates.messageCount !== 0) {
          throw new Error('harness_session_unassigned_transcript_not_empty')
        }
      }
    }

    const metadataCas = expectedRawMetadata === undefined ? '' : ' AND metadata IS ?'
    values.push(id)
    if (expectedRawMetadata !== undefined) values.push(expectedRawMetadata)
    const updated = database.prepare(
      `UPDATE sessions SET ${assignments.join(', ')} WHERE id = ?${metadataCas}`,
    ).run(...values)
    if (expectedRawMetadata !== undefined && updated.changes !== 1) {
      throw new Error('harness_session_metadata_write_conflict')
    }
  }).immediate()
}
