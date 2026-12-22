// SPDX-License-Identifier: MPL-2.0
import { inheritRegexVault } from '../harness/regex/session-regex-vaults'
import { readSessionExtensionAssistantApp } from '@shared/extensions/extensionAssistantApp'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { defaultConversationWorkspace } from '../harness/sessions/session-collaboration-workspaces'
import { randomUUID } from 'node:crypto'

import type {
  CreateSessionBranchCommandRequest,
  CreateSessionCommandRequest,
  CreateSessionCommandResult,
  RendererSafeSessionMetadata,
  RendererSafeSessionMetadataValue,
} from '@shared/chat/sessionHostCommands'
import type { HbsNewSessionPermissionModeId } from '@shared/permissions/permissionProfiles'
import {
  type ProvisionalSessionMetadata,
} from '@shared/chat/provisionalSessionLifecycle'
import {
  createSessionBranchThrough,
  createSessionOnly,
  type DbSessionHistoryBranchResult,
} from './database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from './database/hbs-harness-core-session-profile'
import { MAIN_RESERVED_SESSION_METADATA_KEYS } from './database/main-session-renderer-metadata'
import { stripMainReservedSessionMetadata } from './database/session-metadata-write'
import { normalizeWebSearchExecutionPreference } from '@shared/tools/toolExecutionPlan'
import { validateGenerationOverrides, type GenerationDefaults } from '@shared/contracts/generationScopes'
import { validateSessionVoiceRoutes } from '@shared/contracts/sessionVoiceRoutes'
import {
  normalizeImageGenerationExecutionPreference,
  normalizeLiveVoiceExecutionPreference,
  normalizeSpeechToTextExecutionPreference,
  normalizeTextToSpeechExecutionPreference,
} from '@shared/contracts/modalityRouting'

const MAX_METADATA_DEPTH = 64
const MAX_METADATA_KEY_LENGTH = 512
const MAX_ISSUED_IDENTIFIER_LENGTH = 512

type MutableRendererMetadata = Record<string, RendererSafeSessionMetadataValue>

export interface MainOwnedSessionServiceDependencies {
  readonly now?: () => number
  readonly randomUuid?: () => string
  readonly persist?: typeof createSessionOnly
  readonly permissionModeSeed?: HbsNewSessionPermissionModeId
  readonly webSearchExecutionSeed?: unknown
  readonly imageGenerationExecutionSeed?: unknown
  readonly generationDefaults?: GenerationDefaults
  readonly speechToTextExecutionSeed?: unknown
  readonly textToSpeechExecutionSeed?: unknown
  readonly liveVoiceExecutionSeed?: unknown
}

export interface MainOwnedSessionBranchServiceDependencies {
  readonly now?: () => number
  readonly randomUuid?: () => string
  readonly persist?: typeof createSessionBranchThrough
  readonly permissionModeSeed?: HbsNewSessionPermissionModeId
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function requireExactRequest(value: unknown): CreateSessionCommandRequest {
  if (!isPlainRecord(value)) throw new TypeError('create_session_request_invalid')
  const allowed = new Set(['title', 'initialMetadata', 'provisional'])
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key)) {
      throw new TypeError('create_session_request_fields_invalid')
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor)) {
      throw new TypeError('create_session_request_invalid')
    }
  }
  if (typeof value.title !== 'string') {
    throw new TypeError('create_session_title_invalid')
  }
  if (typeof value.provisional !== 'boolean') {
    throw new TypeError('create_session_provisional_invalid')
  }
  const hasInitialMetadata = Object.prototype.hasOwnProperty.call(value, 'initialMetadata')
  return Object.freeze({
    title: value.title,
    provisional: value.provisional,
    ...(hasInitialMetadata ? { initialMetadata: value.initialMetadata } : {}),
  }) as CreateSessionCommandRequest
}

function requireTitle(value: string): string {
  const title = value.trim()
  if (!title || title.includes('\0')) {
    throw new TypeError('create_session_title_invalid')
  }
  return title
}

function requireIssuedIdentifier(value: unknown, name: string): string {
  const identifier = typeof value === 'string' ? value.trim() : ''
  if (
    !identifier
    || identifier.length > MAX_ISSUED_IDENTIFIER_LENGTH
    || identifier.includes('\0')
  ) {
    throw new Error(`${name}_invalid`)
  }
  return identifier
}

function cloneRendererMetadataValue(
  value: unknown,
  ancestors: WeakSet<object>,
  depth: number,
): RendererSafeSessionMetadataValue {
  if (depth > MAX_METADATA_DEPTH) {
    throw new TypeError('create_session_metadata_budget_exceeded')
  }
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('create_session_metadata_invalid')
    return value
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) {
      throw new TypeError('create_session_metadata_invalid')
    }
    return value
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || ancestors.has(value)) {
      throw new TypeError('create_session_metadata_invalid')
    }
    const keys = Object.keys(value)
    if (keys.length !== value.length) {
      throw new TypeError('create_session_metadata_invalid')
    }
    ancestors.add(value)
    try {
      return Array.from({ length: value.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, index)
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
          throw new TypeError('create_session_metadata_invalid')
        }
        return cloneRendererMetadataValue(descriptor.value, ancestors, depth + 1)
      })
    } finally {
      ancestors.delete(value)
    }
  }
  if (!isPlainRecord(value) || ancestors.has(value)) throw new TypeError('create_session_metadata_invalid')

  ancestors.add(value)
  try {
    const output: MutableRendererMetadata = Object.create(null) as MutableRendererMetadata
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        throw new TypeError('create_session_metadata_invalid')
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor) continue
      if (!('value' in descriptor)) {
        throw new TypeError('create_session_metadata_invalid')
      }
      if (!descriptor.enumerable || descriptor.value === undefined) continue
      if (
        !key
        || key.length > MAX_METADATA_KEY_LENGTH
        || key.includes('\0')
      ) {
        throw new TypeError('create_session_metadata_invalid')
      }
      output[key] = cloneRendererMetadataValue(descriptor.value, ancestors, depth + 1)
    }
    return output
  } finally {
    ancestors.delete(value)
  }
}

export function normalizeRendererSafeSessionMetadata(value: unknown): MutableRendererMetadata | null {
  if (value === undefined || value === null) return null
  const cloned = cloneRendererMetadataValue(value, new WeakSet<object>(), 0)
  if (!isPlainRecord(cloned)) throw new TypeError('create_session_metadata_invalid')
  const stripped = stripMainReservedSessionMetadata(cloned)
  if (!stripped) return null
  for (const key of MAIN_RESERVED_SESSION_METADATA_KEYS) delete stripped[key]
  return Object.keys(stripped).length > 0
    ? stripped as MutableRendererMetadata
    : null
}

function requireMainTimestamp(now: () => number): number {
  const timestamp = now()
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('create_session_main_timestamp_invalid')
  }
  return timestamp
}

/**
 * Creates one canonical product session from Renderer intent. No caller field
 * can choose its identity, timestamps, transcript owner, or Core profile.
 */
export function createMainOwnedSession(
  request: CreateSessionCommandRequest,
  dependencies: Readonly<MainOwnedSessionServiceDependencies> = {},
): CreateSessionCommandResult {
  const input = requireExactRequest(request)
  const title = requireTitle(input.title)
  const requestedMetadata = normalizeRendererSafeSessionMetadata(input.initialMetadata)
  if (requestedMetadata?.generationDefaults !== undefined) throw new TypeError('session_metadata_reserved_field_rejected')
  if (requestedMetadata) validateGenerationOverrides(requestedMetadata)
  validateSessionVoiceRoutes(requestedMetadata)
  if (requestedMetadata?.webSearchExecution !== undefined && normalizeWebSearchExecutionPreference(requestedMetadata.webSearchExecution) === undefined) {
    throw new TypeError('web_search_execution_invalid')
  }
  if (requestedMetadata?.imageGenerationExecution !== undefined && normalizeImageGenerationExecutionPreference(requestedMetadata.imageGenerationExecution) === undefined) {
    throw new TypeError('image_generation_execution_invalid')
  }
  if (requestedMetadata?.speechToTextExecution !== undefined && normalizeSpeechToTextExecutionPreference(requestedMetadata.speechToTextExecution) === undefined) {
    throw new TypeError('speech_to_text_execution_invalid')
  }
  if (requestedMetadata?.textToSpeechExecution !== undefined && normalizeTextToSpeechExecutionPreference(requestedMetadata.textToSpeechExecution) === undefined) {
    throw new TypeError('text_to_speech_execution_invalid')
  }
  if (requestedMetadata?.liveVoiceExecution !== undefined && normalizeLiveVoiceExecutionPreference(requestedMetadata.liveVoiceExecution) === undefined) {
    throw new TypeError('live_voice_execution_invalid')
  }
  const assistantApp = readSessionExtensionAssistantApp(requestedMetadata)
  let fallback: {preferredWorkspaceId:string; preferredWorkspacePath:string} | undefined
  if (assistantApp && !requestedMetadata?.workspaceSlot && !requestedMetadata?.preferredWorkspaceCollectionId
    && !requestedMetadata?.preferredWorkspaceId && !projectSessionIndexNavigationFields(requestedMetadata).workspacePath) {
    const scene = getExtensionManager().resolveAssistantAppSessionProfile(assistantApp)
    if (scene && !scene.source.slotId) {
      const workspace = defaultConversationWorkspace()
      fallback = {preferredWorkspaceId:workspace.id, preferredWorkspacePath:workspace.path}
    }
  }
  const metadata = {
    ...requestedMetadata, ...fallback,
    ...(dependencies.generationDefaults && { generationDefaults: dependencies.generationDefaults }),
    webSearchExecution: requestedMetadata?.webSearchExecution !== undefined
      ? requestedMetadata.webSearchExecution
      : dependencies.webSearchExecutionSeed === undefined ? 'auto' : dependencies.webSearchExecutionSeed,
    ...(requestedMetadata?.imageGenerationExecution !== undefined
      ? { imageGenerationExecution: requestedMetadata.imageGenerationExecution }
      : dependencies.imageGenerationExecutionSeed !== undefined
        ? { imageGenerationExecution: dependencies.imageGenerationExecutionSeed }
        : {}),
    ...(requestedMetadata?.speechToTextExecution !== undefined
      ? { speechToTextExecution: requestedMetadata.speechToTextExecution }
      : dependencies.speechToTextExecutionSeed !== undefined
        ? { speechToTextExecution: dependencies.speechToTextExecutionSeed }
        : {}),
    ...(requestedMetadata?.textToSpeechExecution !== undefined
      ? { textToSpeechExecution: requestedMetadata.textToSpeechExecution }
      : dependencies.textToSpeechExecutionSeed !== undefined
        ? { textToSpeechExecution: dependencies.textToSpeechExecutionSeed }
        : {}),
    ...(requestedMetadata?.liveVoiceExecution !== undefined
      ? { liveVoiceExecution: requestedMetadata.liveVoiceExecution }
      : dependencies.liveVoiceExecutionSeed !== undefined
        ? { liveVoiceExecution: dependencies.liveVoiceExecutionSeed }
        : {}),
  }
  const now = dependencies.now ?? Date.now
  const issueUuid = dependencies.randomUuid ?? randomUUID
  const persist = dependencies.persist ?? createSessionOnly
  const createdAt = requireMainTimestamp(now)
  const id = requireIssuedIdentifier(issueUuid(), 'create_session_main_id')
  const provisionalOwnerToken = input.provisional
    ? requireIssuedIdentifier(issueUuid(), 'create_session_owner_token')
    : undefined
  const provisionalSessionMetadataSeed: ProvisionalSessionMetadata | undefined =
    provisionalOwnerToken === undefined
      ? undefined
      : Object.freeze({
          schemaVersion: 1,
          kind: 'empty_chat_draft',
          ownerToken: provisionalOwnerToken,
          createdAt,
        })

  persist({
    id,
    title,
    createdAt,
    updatedAt: createdAt,
    metadata,
    permissionModeSeed: dependencies.permissionModeSeed ?? 'request',
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    provisionalSessionMetadataSeed,
  })

  const base = {
    id,
    title,
    createdAt,
    updatedAt: createdAt,
    metadata: (metadata ?? null) as RendererSafeSessionMetadata | null,
  }
  return input.provisional
    ? Object.freeze({
        ...base,
        provisional: true,
        provisionalOwnerToken: provisionalOwnerToken!,
      })
    : Object.freeze({ ...base, provisional: false })
}

function requireBranchRequest(value: unknown): Readonly<{
  sourceSessionId: string
  throughMessageId?: string
  title: string
  metadata: MutableRendererMetadata | null
}> {
  if (!isPlainRecord(value)) throw new TypeError('create_session_branch_request_invalid')
  const allowed = new Set(['sourceSessionId', 'throughMessageId', 'title', 'initialMetadata'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TypeError('create_session_branch_request_fields_invalid')
    }
  }
  const sourceSessionId = requireIssuedIdentifier(value.sourceSessionId, 'branch_source_session_id')
  const throughMessageId = value.throughMessageId === undefined
    ? undefined
    : requireIssuedIdentifier(value.throughMessageId, 'branch_message_id')
  return Object.freeze({
    sourceSessionId,
    ...(throughMessageId === undefined ? {} : { throughMessageId }),
    title: requireTitle(typeof value.title === 'string' ? value.title : ''),
    metadata: normalizeRendererSafeSessionMetadata(value.initialMetadata),
  })
}

/** Main mints the target identity and time for the selected history writer. */
export function createMainOwnedSessionBranch(
  request: CreateSessionBranchCommandRequest,
  dependencies: Readonly<MainOwnedSessionBranchServiceDependencies> = {},
): DbSessionHistoryBranchResult {
  const input = requireBranchRequest(request)
  const now = dependencies.now ?? Date.now
  const createdAt = requireMainTimestamp(now)
  const targetId = requireIssuedIdentifier(
    (dependencies.randomUuid ?? randomUUID)(),
    'create_session_branch_main_id',
  )
  const persist = dependencies.persist ?? createSessionBranchThrough
  const result = persist({
    sourceSessionId: input.sourceSessionId,
    ...(input.throughMessageId === undefined ? {} : { throughMessageId: input.throughMessageId }),
    timestamp: createdAt,
    permissionModeSeed: dependencies.permissionModeSeed ?? 'request',
    targetSession: {
      id: targetId,
      title: input.title,
      createdAt,
      updatedAt: createdAt,
      metadata: input.metadata,
    },
  })
  inheritRegexVault(targetId, input.sourceSessionId)
  return result
}
