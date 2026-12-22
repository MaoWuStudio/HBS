// SPDX-License-Identifier: MPL-2.0
import type {
  FinalizeSessionDraftCommandRequest,
  FinalizeSessionDraftCommandResult,
  PatchSessionStateCommandRequest,
  PatchSessionStateCommandResult,
  RenameSessionCommandRequest,
  RenameSessionCommandResult,
  RendererSafeSessionMetadata,
} from '@shared/chat/sessionHostCommands'
import {
  PROVISIONAL_SESSION_METADATA_KEY,
} from '@shared/chat/provisionalSessionLifecycle'
import { assertRendererMutableCanonicalMetadata } from './database/session-mutation-policy'
import { normalizeWebSearchExecutionPreference } from '@shared/tools/toolExecutionPlan'
import { validateGenerationOverrides } from '@shared/contracts/generationScopes'
import { validateSessionVoiceRoutes } from '@shared/contracts/sessionVoiceRoutes'
import {
  normalizeImageGenerationExecutionPreference,
  normalizeLiveVoiceExecutionPreference,
  normalizeSpeechToTextExecutionPreference,
  normalizeTextToSpeechExecutionPreference,
} from '@shared/contracts/modalityRouting'
import { normalizeGenerativeUiPolicy } from '@shared/chat/chatUiArtifactDelivery'

import {
  getDb,
  getSessionById,
  renameSession,
} from './database/app-database'
import {
  projectRendererReadableSessionMetadata,
} from './database/main-session-renderer-metadata'
import {
  finalizeDraftSessionRecord,
} from './database/provisional-session-lifecycle'
import {
  MAIN_PROTECTED_SESSION_METADATA_KEYS,
  patchMainSessionMetadataFieldsInDatabase,
} from './database/session-metadata-write'
import { recordMainSessionTitleUserEdit } from './session-title-lifecycle'
import { normalizeRendererSafeSessionMetadata } from './main-owned-session-service'
import { writeSessionState, type SessionStateWrite } from './session-state-writer'

const MAX_SESSION_ID_LENGTH = 512
const MAX_METADATA_KEY_LENGTH = 512

const PROTECTED_METADATA_KEYS = new Set<string>([...MAIN_PROTECTED_SESSION_METADATA_KEYS, 'generationDefaults'])

export interface MainOwnedSessionStateServiceDependencies {
  readonly now?: () => number
  readonly getSession?: typeof getSessionById
  readonly persistPatch?: typeof patchMainSessionMetadataFieldsInDatabase
  readonly persistFinalize?: typeof finalizeDraftSessionRecord
  readonly persistRename?: typeof renameSession
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function readExactRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  errorCode: string,
): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new TypeError(errorCode)
  const output: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowedKeys.has(key)) throw new TypeError(errorCode)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor)) throw new TypeError(errorCode)
    if (!descriptor.enumerable) continue
    output[key] = descriptor.value
  }
  return output
}

function requireIdentifier(value: unknown, errorCode: string): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (
    !normalized
    || normalized !== value
    || normalized.length > MAX_SESSION_ID_LENGTH
    || normalized.includes('\0')
  ) {
    throw new TypeError(errorCode)
  }
  return normalized
}

function requireMainTimestamp(now: () => number): number {
  const timestamp = now()
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('session_state_main_timestamp_invalid')
  }
  return timestamp
}

function assertRendererMutableMetadataKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : ''
  if (
    !key
    || key !== value
    || key.length > MAX_METADATA_KEY_LENGTH
    || key.includes('\0')
  ) {
    throw new TypeError('session_metadata_patch_key_invalid')
  }
  if (PROTECTED_METADATA_KEYS.has(key)) {
    throw new Error('session_metadata_reserved_field_rejected')
  }
  return key
}

function readDenseRemoveList(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([])
  if (
    !Array.isArray(value)
    || Object.getPrototypeOf(value) !== Array.prototype
  ) {
    throw new TypeError('session_metadata_patch_remove_invalid')
  }
  const result: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw new TypeError('session_metadata_patch_remove_invalid')
    }
    result.push(assertRendererMutableMetadataKey(descriptor.value))
  }
  if (new Set(result).size !== result.length) {
    throw new TypeError('session_metadata_patch_remove_invalid')
  }
  return Object.freeze(result)
}

function readPatchRequest(value: unknown): SessionStateWrite {
  const request = readExactRecord(
    value,
    new Set(['sessionId', 'patch', 'touchUpdatedAt', 'returnMetadata']),
    'session_metadata_patch_request_invalid',
  )
  const sessionId = requireIdentifier(request.sessionId, 'session_metadata_patch_session_id_invalid')
  if (request.touchUpdatedAt !== undefined && typeof request.touchUpdatedAt !== 'boolean') {
    throw new TypeError('session_metadata_patch_touch_invalid')
  }
  if (request.returnMetadata !== undefined && request.returnMetadata !== false) throw new TypeError('session_metadata_patch_request_invalid')
  const patch = readExactRecord(
    request.patch,
    new Set(['set', 'remove']),
    'session_metadata_patch_invalid',
  )
  let set: Record<string, unknown> = {}
  if (patch.set !== undefined) {
    if (!isPlainRecord(patch.set)) throw new TypeError('session_metadata_patch_set_invalid')
    for (const key of Object.keys(patch.set)) assertRendererMutableMetadataKey(key)
    set = normalizeRendererSafeSessionMetadata(patch.set) ?? {}
  }
  const remove = readDenseRemoveList(patch.remove)
  validateGenerationOverrides(set)
  validateSessionVoiceRoutes(set)
  if (Object.prototype.hasOwnProperty.call(set, 'webSearchExecution') && normalizeWebSearchExecutionPreference(set.webSearchExecution) === undefined) {
    throw new TypeError('web_search_execution_invalid')
  }
  if (Object.prototype.hasOwnProperty.call(set, 'imageGenerationExecution') && normalizeImageGenerationExecutionPreference(set.imageGenerationExecution) === undefined) {
    throw new TypeError('image_generation_execution_invalid')
  }
  if (Object.prototype.hasOwnProperty.call(set, 'speechToTextExecution') && normalizeSpeechToTextExecutionPreference(set.speechToTextExecution) === undefined) {
    throw new TypeError('speech_to_text_execution_invalid')
  }
  if (Object.prototype.hasOwnProperty.call(set, 'textToSpeechExecution') && normalizeTextToSpeechExecutionPreference(set.textToSpeechExecution) === undefined) {
    throw new TypeError('text_to_speech_execution_invalid')
  }
  if (Object.prototype.hasOwnProperty.call(set, 'liveVoiceExecution') && normalizeLiveVoiceExecutionPreference(set.liveVoiceExecution) === undefined) {
    throw new TypeError('live_voice_execution_invalid')
  }
  if (Object.prototype.hasOwnProperty.call(set, 'generativeUiPolicy') && normalizeGenerativeUiPolicy(set.generativeUiPolicy) === undefined) {
    throw new TypeError('generative_ui_policy_invalid')
  }
  if (remove.includes('webSearchExecution')) throw new TypeError('web_search_execution_snapshot_required')
  if (remove.includes('imageGenerationExecution')) throw new TypeError('image_generation_execution_snapshot_required')
  if (remove.includes('speechToTextExecution')) throw new TypeError('speech_to_text_execution_snapshot_required')
  if (remove.includes('textToSpeechExecution')) throw new TypeError('text_to_speech_execution_snapshot_required')
  if (remove.includes('liveVoiceExecution')) throw new TypeError('live_voice_execution_snapshot_required')
  if (remove.some((key) => Object.prototype.hasOwnProperty.call(set, key))) {
    throw new TypeError('session_metadata_patch_conflict')
  }
  return Object.freeze({
    sessionId,
    set,
    remove,
    touchUpdatedAt: request.touchUpdatedAt === true,
    returnMetadata: request.returnMetadata !== false,
  })
}

function requireMutableSession(sessionId: string, getSession: typeof getSessionById) {
  const session = getSession(sessionId)
  if (!session) throw new Error('session_not_found')
  assertRendererMutableCanonicalMetadata(session.metadata)
  return session
}

function rendererMetadata(
  metadata: Record<string, unknown> | null | undefined,
): RendererSafeSessionMetadata | null {
  const projected = projectRendererReadableSessionMetadata(metadata)
  if (!projected) return null
  const detached = { ...projected }
  delete detached[PROVISIONAL_SESSION_METADATA_KEY]
  return Object.keys(detached).length > 0
    ? detached as RendererSafeSessionMetadata
    : null
}

function patchReceipt(
  input: SessionStateWrite,
  committed: ReturnType<typeof patchMainSessionMetadataFieldsInDatabase>,
): PatchSessionStateCommandResult {
  return Object.freeze({
    sessionId: input.sessionId,
    updatedAt: committed.updatedAt,
    metadata: input.returnMetadata ? rendererMetadata(committed.metadata) : null,
  })
}

/** Validate before crossing the worker boundary. Only committed state may reach IPC. */
export function patchRendererSessionState(request: unknown): Promise<PatchSessionStateCommandResult> {
  const input = readPatchRequest(request)
  return writeSessionState(getDb(), input).then(committed => patchReceipt(input, committed))
}

/** Synchronous host callers own their own mutation and notification sequence. */
export function patchMainOwnedSessionState(
  request: PatchSessionStateCommandRequest,
  dependencies: Readonly<MainOwnedSessionStateServiceDependencies> = {},
): PatchSessionStateCommandResult {
  const input = readPatchRequest(request)
  const updatedAt = input.touchUpdatedAt
    ? requireMainTimestamp(dependencies.now ?? Date.now)
    : undefined
  const persist = dependencies.persistPatch ?? patchMainSessionMetadataFieldsInDatabase
  // The incoming patch was validated above. Main-generated readable context can
  // grow beyond the incoming-metadata budget without blocking a preference edit.
  const committed = persist(getDb(), input.sessionId, {
    set: input.set,
    remove: input.remove,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }, {
    assertCurrentMetadata: assertRendererMutableCanonicalMetadata,
  })
  return patchReceipt(input, committed)
}

function readFinalizeRequest(value: unknown): FinalizeSessionDraftCommandRequest {
  const request = readExactRecord(
    value,
    new Set(['sessionId', 'provisionalOwnerToken', 'title', 'taskDescription']),
    'finalize_session_draft_request_invalid',
  )
  const title = typeof request.title === 'string' ? request.title.trim() : ''
  if (!title || title.includes('\0')) {
    throw new TypeError('finalize_session_draft_title_invalid')
  }
  if (
    typeof request.taskDescription !== 'string'
    || request.taskDescription.includes('\0')
  ) {
    throw new TypeError('finalize_session_draft_description_invalid')
  }
  return Object.freeze({
    sessionId: requireIdentifier(request.sessionId, 'finalize_session_draft_session_id_invalid'),
    provisionalOwnerToken: requireIdentifier(
      request.provisionalOwnerToken,
      'finalize_session_draft_owner_token_invalid',
    ),
    title,
    taskDescription: request.taskDescription.trim(),
  })
}

/** Finalizes only the exact Main-issued empty-draft incarnation. */
export function finalizeMainOwnedSessionDraft(
  request: FinalizeSessionDraftCommandRequest,
  dependencies: Readonly<MainOwnedSessionStateServiceDependencies> = {},
): FinalizeSessionDraftCommandResult {
  const input = readFinalizeRequest(request)
  const updatedAt = requireMainTimestamp(dependencies.now ?? Date.now)
  const persist = dependencies.persistFinalize ?? finalizeDraftSessionRecord
  const committed = persist(getDb(), {
    sessionId: input.sessionId,
    provisionalOwnerToken: input.provisionalOwnerToken,
    title: input.title,
    updatedAt,
    taskDescription: input.taskDescription,
  })
  return Object.freeze({
    sessionId: committed.sessionId,
    title: committed.title,
    updatedAt: committed.updatedAt,
    ...(committed.taskDescription
      ? { taskDescription: committed.taskDescription }
      : {}),
    metadata: rendererMetadata(committed.metadata),
  })
}

/** Renames one mutable product session using Main-owned validation and time. */
export function renameMainOwnedSession(
  request: RenameSessionCommandRequest,
  dependencies: Readonly<MainOwnedSessionStateServiceDependencies> = {},
): RenameSessionCommandResult {
  const input = readExactRecord(
    request,
    new Set(['sessionId', 'title']),
    'rename_session_request_invalid',
  )
  const sessionId = requireIdentifier(input.sessionId, 'rename_session_id_invalid')
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title || title.includes('\0')) {
    throw new TypeError('rename_session_title_invalid')
  }
  const getSession = dependencies.getSession ?? getSessionById
  requireMutableSession(sessionId, getSession)
  const updatedAt = requireMainTimestamp(dependencies.now ?? Date.now)
  const persist = dependencies.persistRename ?? renameSession
  persist(sessionId, title, updatedAt)
  recordMainSessionTitleUserEdit(sessionId)
  return Object.freeze({ sessionId, title, updatedAt })
}
