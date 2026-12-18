// SPDX-License-Identifier: MPL-2.0
import { isExecutionBackend } from '@shared/providers/executionRoute'
import { readChatAttachmentAnnotationIds } from '@shared/chat/chatUserTurnDraft'
import {
  CONVERSATION_CONTEXT_METADATA_KEY,
  isConversationContextMetadata,
  type ConversationContextMetadata,
  type ConversationObjectRef,
} from '@shared/chat/conversationContext'
import type {
  RendererHistoryAttachment,
  RendererHistoryMessage,
  RendererMessagePage,
  RendererSessionHistoryBranchResult,
  RendererSessionHistoryMutationResult,
  RendererSessionHistoryMutationWithSessionResult,
  RendererSessionHistoryTruncateResult,
} from '@shared/chat/rendererMessagePage'
import type {
  ContentSegment,
  ContextCompactionFold,
  PersistedBackendType,
  ReasoningSummaryFold,
  ToolCall,
} from '@shared/chat/workbenchMessageProtocol'
import { validateProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { projectSerializedPayloadForRenderer } from '@shared/runtime/rendererStructuredPayloadProjection'
import { projectToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { readChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'

import type {
  DbMessage,
  DbMessagePage,
  DbSessionHistoryBranchResult,
  DbSessionHistoryMutationResult,
  DbSessionHistoryMutationWithSessionResult,
  DbSessionHistoryTruncateResult,
} from './database/app-database'
import { projectHarnessCoreMessagesForRenderer } from './database/harness-core-message-renderer-projection'
import { projectRendererSessionInfo } from './session-index-projection'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

function parseJsonArray(raw: string | null | undefined): unknown[] | undefined {
  const parsed = parseJson(raw)
  return Array.isArray(parsed) ? [...parsed] : undefined
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function projectReasoningSummaryFold(value: unknown): ReasoningSummaryFold | undefined {
  if (!isRecord(value)) return undefined
  return {
    ...projectOptionalStringFields(value, [
      'id',
      'title',
      'summary',
      'source',
      'createdAt',
    ]),
    ...projectOptionalStringArrayFields(value, [
      'decisionBasis',
      'assumptions',
      'risks',
      'nextSteps',
      'evidence',
      'refs',
    ]),
  }
}

function projectContextCompactionFold(value: unknown): ContextCompactionFold | undefined {
  if (!isRecord(value)) return undefined
  return {
    ...projectOptionalStringFields(value, [
      'id',
      'segmentId',
      'title',
      'summary',
      'channel',
      'trigger',
      'createdAt',
    ]),
    ...projectOptionalStringArrayFields(value, [
      'retained',
      'omitted',
      'recoveryPoints',
      'decisions',
      'risks',
      'nextSteps',
      'files',
      'refs',
    ]),
    ...projectOptionalFiniteNumberFields(value, [
      'sourceMessageCount',
      'retainedMessageCount',
      'sourceTokens',
      'summaryTokens',
      'replacementTokens',
      'savedTokens',
      'durationMs',
    ]),
  }
}

function projectOptionalStringFields<T extends string>(
  value: Record<string, unknown>,
  fields: readonly T[],
): Partial<Record<T, string>> {
  return Object.fromEntries(fields.flatMap((field) => (
    typeof value[field] === 'string' ? [[field, value[field]]] : []
  ))) as Partial<Record<T, string>>
}

function projectOptionalStringArrayFields<T extends string>(
  value: Record<string, unknown>,
  fields: readonly T[],
): Partial<Record<T, string[]>> {
  return Object.fromEntries(fields.flatMap((field) => {
    const projected = optionalStringArray(value[field])
    return projected ? [[field, projected]] : []
  })) as Partial<Record<T, string[]>>
}

function projectOptionalFiniteNumberFields<T extends string>(
  value: Record<string, unknown>,
  fields: readonly T[],
): Partial<Record<T, number>> {
  return Object.fromEntries(fields.flatMap((field) => (
    typeof value[field] === 'number' && Number.isFinite(value[field])
      ? [[field, value[field]]]
      : []
  ))) as Partial<Record<T, number>>
}

function projectProviderToolCallReference(
  value: Record<string, unknown>,
  toolCallId: string,
): { valid: true; reference?: ToolCall['providerToolCallRef'] } | { valid: false } {
  const fieldPresent = Object.prototype.hasOwnProperty.call(value, 'providerToolCallRef')
  const validation = validateProviderToolCallReference(value.providerToolCallRef, {
    fieldPresent,
    toolCallId,
  })
  if (validation.status === 'invalid') return { valid: false }
  return validation.status === 'valid'
    ? { valid: true, reference: validation.reference }
    : { valid: true }
}

function projectContentSegment(value: unknown): ContentSegment | undefined {
  if (!isRecord(value) || typeof value.type !== 'string') return undefined
  if (value.type === 'text' || value.type === 'thinking') {
    return typeof value.content === 'string'
      ? { type: value.type, content: value.content }
      : undefined
  }
  if (value.type === 'provider_activity') {
    return typeof value.activityId === 'string' && value.activityId
      ? { type: 'provider_activity', activityId: value.activityId } : undefined
  }
  if (value.type === 'runtime-capability') {
    return typeof value.itemId === 'string' && value.itemId
      ? { type: value.type, itemId: value.itemId }
      : undefined
  }
  if (value.type === 'tool') {
    if (typeof value.toolCallId !== 'string' || !value.toolCallId) return undefined
    const providerReference = projectProviderToolCallReference(value, value.toolCallId)
    if (!providerReference.valid) return undefined
    return {
      type: value.type,
      toolCallId: value.toolCallId,
      ...(providerReference.reference
        ? { providerToolCallRef: providerReference.reference }
        : {}),
    }
  }
  if (value.type === 'reasoning-summary') {
    const fold = projectReasoningSummaryFold(value.fold)
    return fold ? { type: value.type, fold } : undefined
  }
  if (value.type === 'context-compaction') {
    const fold = projectContextCompactionFold(value.fold)
    return fold ? { type: value.type, fold } : undefined
  }
  return undefined
}

const TOOL_CALL_STATUSES = new Set<ToolCall['status']>([
  'pending',
  'running',
  'completed',
  'failed',
])

type ToolResultOwner = { sessionId: string; messageId: string; historySequence: number }

function projectToolCall(value: unknown, owner?: ToolResultOwner): ToolCall | undefined {
  if (
    !isRecord(value)
    || typeof value.id !== 'string'
    || !value.id
    || typeof value.name !== 'string'
    || !value.name
    || !(isRecord(value.arguments) || value.arguments === null && typeof value.argumentsJson === 'string')
    || typeof value.status !== 'string'
    || !TOOL_CALL_STATUSES.has(value.status as ToolCall['status'])
  ) return undefined
  const providerReference = projectProviderToolCallReference(value, value.id)
  if (!providerReference.valid) return undefined
  if (
    value.executionProvenance !== undefined
    && value.executionProvenance !== 'provider_observed'
  ) return undefined
  const version = typeof value.resultReadbackVersion === 'string' && /^[a-f0-9]{64}$/u.test(value.resultReadbackVersion)
    ? value.resultReadbackVersion : undefined
  return {
    id: value.id,
    name: value.name,
    arguments: value.arguments === null ? null : { ...value.arguments },
    status: value.status as ToolCall['status'],
    ...(typeof value.argumentsJson === 'string' ? { argumentsJson: value.argumentsJson } : {}),
    ...(typeof value.result === 'string'
      ? { result: projectSerializedPayloadForRenderer(value.result) }
      : {}),
    ...(version && owner && value.status === 'completed' && value.parentCallId === undefined
      ? { resultReadback: { ...owner, toolCallId: value.id, resultVersion: version } } : {}),
    // 不在这里显式放行，重载后展示数据会被静默丢掉：实时看得见、重开就没了。
    ...(projectToolCallDisplayJson(value.displayJson)
      ? { displayJson: projectToolCallDisplayJson(value.displayJson)! }
      : {}),
    ...(providerReference.reference
      ? { providerToolCallRef: providerReference.reference }
      : {}),
    ...(value.executionProvenance === 'provider_observed'
      ? { executionProvenance: value.executionProvenance }
      : {}),
    ...(typeof value.providerName === 'string' ? { providerName: value.providerName } : {}),
    ...(typeof value.parentCallId === 'string' ? { parentCallId: value.parentCallId } : {}),
  }
}

function projectJsonArray<T>(
  raw: string | null | undefined,
  projector: (value: unknown) => T | undefined,
): T[] | undefined {
  const parsed = parseJsonArray(raw)
  if (!parsed) return undefined
  return parsed.flatMap((value) => {
    const projected = projector(value)
    return projected ? [projected] : []
  })
}

function projectMetadata(
  raw: string | null | undefined,
  role: RendererHistoryMessage['role'],
): Record<string, unknown> | undefined {
  const parsed = parseJson(raw)
  if (!isRecord(parsed)) return undefined
  const metadata = { ...parsed }
  delete metadata.runtimeActivity
  delete metadata.continuation
  if (role !== 'user') {
    delete metadata.capturedContext
    delete metadata.conversationContextSnapshot
    delete metadata[CONVERSATION_CONTEXT_METADATA_KEY]
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined
}

function readCapturedContext(
  metadata: Record<string, unknown> | undefined,
): ConversationContextMetadata | undefined {
  if (!metadata) return undefined
  const candidates = [
    metadata.capturedContext,
    metadata.conversationContextSnapshot,
    metadata[CONVERSATION_CONTEXT_METADATA_KEY],
  ]
  return candidates.find(isConversationContextMetadata)
}

function projectExplicitRefs(
  metadata: Record<string, unknown> | undefined,
): ConversationObjectRef[] | undefined {
  if (!Array.isArray(metadata?.explicitRefs)) return undefined
  const refs = metadata.explicitRefs.flatMap((value): ConversationObjectRef[] => {
    if (
      !isRecord(value)
      || typeof value.kind !== 'string'
      || !value.kind
      || typeof value.ref !== 'string'
      || !value.ref
    ) return []
    const optionalFields = [
      'id',
      'path',
      'title',
      'workspacePath',
      'parentRef',
      'runId',
      'blockId',
      'source',
    ] as const
    return [{
      kind: value.kind,
      ref: value.ref,
      ...Object.fromEntries(optionalFields.flatMap((field) => (
        typeof value[field] === 'string' ? [[field, value[field]]] : []
      ))),
      ...(Array.isArray(value.blockIds)
        ? { blockIds: value.blockIds.filter((entry): entry is string => typeof entry === 'string') }
        : {}),
    }]
  })
  return refs.length > 0 ? refs : undefined
}

function projectBackendType(value: unknown): PersistedBackendType | undefined {
  return isExecutionBackend(value) ? value : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export function projectRendererHistoryAttachments(
  raw: string | null | undefined,
  imageReadback = false,
): RendererHistoryAttachment[] | undefined {
  const parsed = parseJson(raw)
  if (!Array.isArray(parsed)) return undefined
  const attachments = parsed.flatMap((value): RendererHistoryAttachment[] => {
    if (
      !isRecord(value)
      || (value.type !== 'image' && value.type !== 'file')
      || typeof value.name !== 'string'
    ) return []
    const source = readChatAttachmentSource(value.source)
    const storedFile = value.type === 'file' && (value.content === undefined || value.content === '')
      ? readChatStoredFile(value.storedFile)
      : null
    const annotationIds = value.annotationIds === undefined ? undefined : readChatAttachmentAnnotationIds(value.annotationIds)
    if (annotationIds === null) throw new Error('Stored annotation attachment association is invalid.')
    return [{
      type: value.type,
      name: value.name,
      ...(typeof value.content === 'string' ? { content: value.content } : {}),
      ...(imageReadback && value.type === 'image' && typeof value.imageReadbackDigest === 'string' && /^[a-f0-9]{64}$/u.test(value.imageReadbackDigest) ? { imageReadbackDigest: value.imageReadbackDigest } : {}),
      ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
      ...(storedFile ? { storedFile } : {}),
      ...(source ? { source } : {}),
      ...(annotationIds ? { annotationIds } : {}),
    }]
  })
  return attachments.length > 0 ? attachments : undefined
}

/** The only SQLite-row decoder allowed on the Main-to-Renderer history path. */
export function projectRendererHistoryMessage(
  sessionId: string,
  row: Readonly<DbMessage>,
  deferLargeToolResults = false,
): RendererHistoryMessage {
  if (row.sessionId !== sessionId) {
    throw new Error('renderer_history_message_session_mismatch')
  }
  if (row.role !== 'user' && row.role !== 'assistant' && row.role !== 'system') {
    throw new Error('renderer_history_message_role_invalid')
  }
  if (!row.id || typeof row.content !== 'string' || !Number.isFinite(row.timestamp)) {
    throw new Error('renderer_history_message_identity_invalid')
  }
  if (
    typeof row.isComplete !== 'boolean'
    && row.isComplete !== 0
    && row.isComplete !== 1
  ) {
    throw new Error('renderer_history_message_completion_invalid')
  }

  const metadata = projectMetadata(row.metadata, row.role)
  const capturedContext = row.role === 'user' ? readCapturedContext(metadata) : undefined
  const explicitRefs = projectExplicitRefs(metadata)
  const segments = projectJsonArray(row.segments, projectContentSegment)
  const owner = deferLargeToolResults && row.role === 'assistant' && row.historySequence !== undefined
    ? { sessionId, messageId: row.id, historySequence: row.historySequence }
    : undefined
  const toolCalls = projectJsonArray(row.toolCalls, (value) => projectToolCall(value, owner))
  const attachments = projectRendererHistoryAttachments(row.attachments, true)
  const backendType = projectBackendType(row.backendType)
  const modelId = optionalString(row.modelId)
  const modelLabel = optionalString(row.modelLabel)
  const providerLabel = optionalString(row.providerLabel)
  const thinking = optionalString(row.thinking)
  const agentName = optionalString(row.agentName)

  return {
    id: row.id,
    role: row.role,
    content: row.content,
    timestamp: row.timestamp,
    isComplete: Boolean(row.isComplete),
    ...(Number.isSafeInteger(row.historySequence) && row.historySequence! > 0
      ? { historySequence: row.historySequence }
      : {}),
    ...(backendType ? { backendType } : {}),
    ...(modelId ? { modelId } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(providerLabel ? { providerLabel } : {}),
    ...(thinking ? { thinking } : {}),
    ...(agentName ? { agentName } : {}),
    ...(segments ? { segments } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    ...(metadata ? { meta: metadata } : {}),
    ...(capturedContext ? { capturedContext } : {}),
    ...(explicitRefs ? { explicitRefs } : {}),
    ...(attachments ? { attachments } : {}),
  }
}

export function projectRendererMessagePage(
  sessionId: string,
  page: Readonly<DbMessagePage>,
  deferLargeToolResults = false,
): RendererMessagePage {
  if (!sessionId) throw new Error('renderer_message_page_session_invalid')
  if (!Array.isArray(page.messages)) throw new Error('renderer_message_page_messages_invalid')
  if (typeof page.hasMore !== 'boolean') throw new Error('renderer_message_page_has_more_invalid')
  if (!Number.isSafeInteger(page.historyRevision) || page.historyRevision < 0) {
    throw new Error('renderer_message_page_history_revision_invalid')
  }
  const firstHistorySequence = projectPageHistorySequence(
    page.firstHistorySequence,
    'first',
  )
  const lastHistorySequence = projectPageHistorySequence(
    page.lastHistorySequence,
    'last',
  )
  if (
    (firstHistorySequence === null) !== (lastHistorySequence === null)
    || (
      firstHistorySequence !== null
      && lastHistorySequence !== null
      && firstHistorySequence > lastHistorySequence
    )
  ) {
    throw new Error('renderer_message_page_history_range_invalid')
  }
  const messages = projectHarnessCoreMessagesForRenderer(page.messages)
    .map((row) => projectRendererHistoryMessage(sessionId, row, deferLargeToolResults))
  return {
    messages,
    hasMore: page.hasMore,
    ...(page.hasNewer === undefined ? {} : { hasNewer: page.hasNewer }),
    historyRevision: page.historyRevision,
    firstHistorySequence,
    lastHistorySequence,
    ...(page.rewindStatus === undefined ? {} : { rewindStatus: page.rewindStatus }),
  }
}

function projectPageHistorySequence(
  value: unknown,
  field: 'first' | 'last',
): number | null {
  if (value === null) return null
  if (Number.isSafeInteger(value) && Number(value) > 0) return Number(value)
  throw new Error(`renderer_message_page_${field}_history_sequence_invalid`)
}

export function projectRendererSessionHistoryMutation(
  mutation: Readonly<DbSessionHistoryMutationResult>,
): RendererSessionHistoryMutationResult {
  if (typeof mutation.sessionId !== 'string' || !mutation.sessionId) {
    throw new Error('renderer_history_mutation_session_invalid')
  }
  if (!Number.isSafeInteger(mutation.messageCount) || mutation.messageCount < 0) {
    throw new Error('renderer_history_mutation_message_count_invalid')
  }
  if (!Number.isSafeInteger(mutation.historyRevision) || mutation.historyRevision < 0) {
    throw new Error('renderer_history_mutation_revision_invalid')
  }
  if (mutation.messagePage.historyRevision !== mutation.historyRevision) {
    throw new Error('renderer_history_mutation_page_revision_mismatch')
  }
  return {
    sessionId: mutation.sessionId,
    messageCount: mutation.messageCount,
    historyRevision: mutation.historyRevision,
    messagePage: projectRendererMessagePage(mutation.sessionId, mutation.messagePage, true),
  }
}

export function projectRendererSessionHistoryMutationWithSession(
  mutation: Readonly<DbSessionHistoryMutationWithSessionResult>,
): RendererSessionHistoryMutationWithSessionResult {
  if (mutation.session.id !== mutation.sessionId) {
    throw new Error('renderer_history_mutation_session_projection_mismatch')
  }
  return {
    ...projectRendererSessionHistoryMutation(mutation),
    session: projectRendererSessionInfo(mutation.session),
  }
}

export function projectRendererSessionHistoryTruncate(
  mutation: Readonly<DbSessionHistoryTruncateResult>,
): RendererSessionHistoryTruncateResult {
  const replayUser = mutation.replayUser
  const replayAttachments = replayUser
    ? projectRendererHistoryAttachments(replayUser.attachments)
    : undefined
  return {
    ...projectRendererSessionHistoryMutation(mutation),
    ...(replayUser
      ? {
          replayUser: {
            id: replayUser.id,
            content: replayUser.content,
            ...(replayUser.modelContent ? { modelContent: replayUser.modelContent } : {}),
            ...(replayAttachments ? { attachments: replayAttachments } : {}),
          },
        }
      : {}),
  }
}

export function projectRendererSessionHistoryBranch(
  mutation: Readonly<DbSessionHistoryBranchResult>,
): RendererSessionHistoryBranchResult {
  return {
    ...projectRendererSessionHistoryMutationWithSession(mutation),
    sourceSessionId: mutation.sourceSessionId,
    throughMessageId: mutation.throughMessageId,
  }
}
