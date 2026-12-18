// SPDX-License-Identifier: MPL-2.0
import { rememberVerifiedImageDigest } from '../../providers/assets/verified-image-digest'
import { type readSessionImageEnvelope, isCanonicalSessionImageBase64, readProjectedImageDigests, type SessionImageWriteBatch } from './session-image-storage'
import { readProjectedDeferredToolResult, type ProjectedDeferredToolResult } from './session-text-storage'

import {
  serializeJson,
  decodeHarnessMessage,
  decodeHarnessTextMessage,
  readHarnessNestedToolSource,
  type HarnessContentPart,
  type HarnessAssistantPart,
  type HarnessMessage,
  type HarnessProviderContinuation,
  type HarnessToolCall,
  type HarnessToolResultReference,
  type JsonObject,
  type JsonValue,
} from '@hongbaoshu/harness-core'

import {
  projectCoreToolResultForDisplay,
  readToolCallDisplayJsonFromMetadata,
} from '@shared/runtime/readback/toolCallDisplay'
import type { DbMessage } from './app-database'
import { hashRendererToolResult, preservesRendererToolResultShape, splitRendererToolResult } from '../renderer-tool-result-text'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import { readHbsUserFileAttachments } from './hbs-user-file-attachments'
import {
  readHbsHarnessCorePresentation,
  readHbsHarnessCoreAttachmentMetadata,
  type HbsHarnessCorePresentation,
} from './hbs-harness-core-presentation'

export const HBS_HARNESS_CORE_MESSAGE_METADATA_KEY = 'harnessCoreMessageV1'

const HBS_SAFE_ATTACHMENT_MEDIA_TYPES = new Set([
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
])

export function isRasterAttachmentMediaType(value: string): boolean {
  return HBS_SAFE_ATTACHMENT_MEDIA_TYPES.has(value)
}

type HarnessMessageEnvelope = Readonly<{
  schemaVersion: 1
  content: readonly HarnessContentPart[]
  reasoning?: string
  delivery?: 'async'
  assistantParts?: readonly HarnessAssistantPart[]
  providerActivities?: HarnessMessage['providerActivities']
  outcome?: HarnessMessage['outcome']
  modelVisibility?: HarnessMessage['modelVisibility']
  providerContinuation?: Readonly<HarnessProviderContinuation>
  finishReason?: string
  modelMetadata?: readonly JsonObject[]
  finalOutput?: HarnessMessage['finalOutput']
  toolCalls?: readonly HarnessToolCall[]
  toolResult?: Readonly<HarnessToolResultReference>
  metadata?: JsonObject
}>

interface HbsImageAttachmentProjection {
  readonly type: 'image' | 'file'
  readonly name: string
  readonly mimeType?: string
  readonly content?: string
  readonly imageReadbackDigest?: string
  readonly storedFile?: ChatStoredFile
  readonly source?: ChatAttachmentSource
  readonly annotationIds?: readonly string[]
}

interface HbsToolCallProjection {
  readonly id: string
  readonly parentCallId?: string
  readonly name: string
  readonly arguments: JsonObject | null
  readonly argumentsJson: string
  readonly status: 'pending' | 'completed' | 'failed'
  readonly result?: string
  readonly resultReadbackVersion?: string
  /** 只给界面看的附带数据；与 result 并排落盘，重载时经白名单还原。 */
  readonly displayJson?: string
}


function codecError(reason: string): TypeError {
  return new TypeError(`Invalid HBS Harness Core message: ${reason}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw codecError(`${label} must be a non-empty string.`)
  }
  return value
}

function parseEnvelope(value: unknown): HarnessMessageEnvelope {
  if (
    !isRecord(value)
    || value.schemaVersion !== 1
    || !Object.hasOwn(value, 'content')
    || value.content === undefined
  ) {
    throw codecError('reserved metadata envelope is malformed or has an unsupported schema version.')
  }
  return value as unknown as HarnessMessageEnvelope
}

function parseMessage(value: unknown): HarnessMessage {
  let decoded: HarnessMessage
  try {
    decoded = decodeHarnessMessage(value)
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : 'message is invalid.'
    throw codecError(reason)
  }
  const presentation = readHbsHarnessCorePresentation(decoded.metadata)
  if (presentation && presentation.role !== decoded.role) {
    throw codecError('presentation metadata role does not match message.role.')
  }
  return decoded
}

const projectedImageDigests = new WeakMap<HarnessContentPart, string>()
const projectedDeferredToolMessages = new WeakMap<HarnessMessage, ProjectedDeferredToolResult>()

function projectAttachmentValues(
  content: readonly HarnessContentPart[],
  metadata?: JsonObject,
  batch?: SessionImageWriteBatch,
  display = false,
): readonly HbsImageAttachmentProjection[] {
  let imageIndex = 0
  const images = content.flatMap((part, index) => {
    if (part.type !== 'image') return []
    const mediaType = part.source.mediaType?.trim().toLowerCase()
    const safeContent = part.source.type === 'base64'
      && mediaType !== undefined
      && isRasterAttachmentMediaType(mediaType)
      && (batch ? batch.isCanonical(part.source.data) : isCanonicalSessionImageBase64(part.source.data))
      ? part.source.data
      : undefined
    const imageReadbackDigest = display && mediaType && isRasterAttachmentMediaType(mediaType)
      ? projectedImageDigests.get(part) : undefined
    const name = part.name?.trim() || `image-${index + 1}`
    const attachmentMetadata = readHbsHarnessCoreAttachmentMetadata(metadata, imageIndex++, name)
    return [Object.freeze({
      type: 'image' as const,
      name,
      ...(mediaType ? { mimeType: mediaType } : {}),
      ...(safeContent === undefined ? {} : { content: safeContent }),
      ...(imageReadbackDigest ? { imageReadbackDigest } : {}),
      ...attachmentMetadata,
    })]
  })
  const attachments: HbsImageAttachmentProjection[] = [...images]
  for (const file of readHbsUserFileAttachments(metadata)) {
    const { attachmentId: _id, attachmentIndex, ...attachment } = file
    attachments.splice(attachmentIndex, 0, attachment)
  }
  return Object.freeze(attachments)
}

function serializeAttachments(
  attachments: readonly HbsImageAttachmentProjection[],
): string | undefined {
  return attachments.length === 0 ? undefined : JSON.stringify(attachments)
}

/** Explicit replay/edit needs the original attachment bytes for this user message alone. */
export function serializeReplayUserAttachments(message: HarnessMessage): string | null {
  return serializeAttachments(projectAttachmentValues(message.content, message.metadata)) ?? null
}

function projectToolCallValues(
  toolCalls: readonly HarnessToolCall[] | undefined,
): HbsToolCallProjection[] | undefined {
  if (!toolCalls || toolCalls.length === 0) return undefined
  return toolCalls.map((call) => ({
    id: call.id,
    name: call.name,
    arguments: call.arguments,
    argumentsJson: call.argumentsJson,
    status: 'pending' as const,
  }))
}

function serializeToolCalls(
  toolCalls: readonly HbsToolCallProjection[] | undefined,
): string | undefined {
  return toolCalls === undefined ? undefined : serializeJson(toolCalls as unknown as JsonValue)
}

/** Preserve the existing durable row encoding; display changes belong to the read model. */
function projectDurableToolResult(
  message: Readonly<HarnessMessage>,
): Pick<HbsToolCallProjection, 'result' | 'displayJson'> {
  const text = message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
  const displayJson = readToolCallDisplayJsonFromMetadata(message.metadata)
  return {
    result: text || `Tool result: ${message.toolResult?.status ?? 'unknown'}`,
    ...(displayJson ? { displayJson } : {}),
  }
}

const encodedMessages = new WeakMap<Readonly<HarnessMessage>, { sessionId: string; row: DbMessage }>()

function messageEnvelope(normalized: Readonly<HarnessMessage>): HarnessMessageEnvelope {
  return {
    schemaVersion: 1,
    content: normalized.content,
    ...(normalized.delivery === undefined ? {} : { delivery: normalized.delivery }),
    ...(normalized.reasoning === undefined ? {} : { reasoning: normalized.reasoning }),
    ...(normalized.assistantParts === undefined ? {} : { assistantParts: normalized.assistantParts }),
    ...(normalized.providerActivities === undefined ? {} : { providerActivities: normalized.providerActivities }),
    ...(normalized.outcome === undefined ? {} : { outcome: normalized.outcome }),
    ...(normalized.modelVisibility === undefined ? {} : { modelVisibility: normalized.modelVisibility }),
    ...(normalized.providerContinuation === undefined ? {} : { providerContinuation: normalized.providerContinuation }),
    ...(normalized.finishReason === undefined ? {} : { finishReason: normalized.finishReason }),
    ...(normalized.modelMetadata === undefined ? {} : { modelMetadata: normalized.modelMetadata }),
    ...(normalized.finalOutput === undefined ? {} : { finalOutput: normalized.finalOutput }),
    ...(normalized.toolCalls === undefined ? {} : { toolCalls: normalized.toolCalls }),
    ...(normalized.toolResult === undefined ? {} : { toolResult: normalized.toolResult }),
    ...(normalized.metadata === undefined ? {} : { metadata: normalized.metadata }),
  }
}

interface StorageImageProjection {
  batch: SessionImageWriteBatch
  fields(message: Readonly<HarnessMessage>, attachments: readonly HbsImageAttachmentProjection[]): {
    metadata: string
    attachments?: string
  }
}

function encodeNormalizedHarnessMessageToHbsDbMessage(
  sessionId: string,
  message: Readonly<HarnessMessage>,
  packImages?: StorageImageProjection,
  display = false,
): { normalized: HarnessMessage; row: DbMessage } {
  const normalizedSessionId = requireNonEmptyString(sessionId, 'sessionId')
  const normalized = parseMessage(message)
  const cached = encodedMessages.get(normalized)
  if (!packImages && cached?.sessionId === normalizedSessionId
    && (!display || !normalized.content.some(part => projectedImageDigests.has(part)))) {
    return { normalized, row: cached.row }
  }
  const presentation: HbsHarnessCorePresentation | undefined =
    readHbsHarnessCorePresentation(normalized.metadata)
  const toolCalls = serializeToolCalls(projectToolCallValues(normalized.toolCalls))
  const attachmentValues = projectAttachmentValues(normalized.content, normalized.metadata, packImages?.batch, display)
  const packed = packImages?.fields(normalized, attachmentValues)
  const attachments = packed ? packed.attachments : serializeAttachments(attachmentValues)
  const row: DbMessage = Object.freeze({
    id: normalized.id,
    sessionId: normalizedSessionId,
    role: normalized.role,
    content: presentation?.role === 'user' && presentation.displayContent !== undefined
      ? presentation.displayContent
      : normalized.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join(''),
    ...(presentation?.role !== 'assistant' || presentation.backendType === undefined
      ? {} : { backendType: presentation.backendType }),
    ...(presentation?.role !== 'assistant' || presentation.modelId === undefined
      ? {} : { modelId: presentation.modelId }),
    ...(presentation?.role !== 'assistant' || presentation.modelLabel === undefined
      ? {} : { modelLabel: presentation.modelLabel }),
    ...(presentation?.role !== 'assistant' || presentation.providerLabel === undefined
      ? {} : { providerLabel: presentation.providerLabel }),
    ...(normalized.reasoning === undefined ? {} : { thinking: normalized.reasoning }),
    ...(normalized.assistantParts === undefined ? {} : {
      segments: JSON.stringify(normalized.assistantParts.map((part) => (
        part.type === 'tool_call'
          ? { type: 'tool', toolCallId: part.callId }
          : part.type === 'provider_activity'
            ? { type: 'provider_activity', activityId: part.activityId }
          : { type: part.type === 'reasoning' ? 'thinking' : 'text', content: part.text }
      ))),
    }),
    timestamp: normalized.createdAt,
    isComplete: true,
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(attachments === undefined ? {} : { attachments }),
    ...(display ? {} : { metadata: packed?.metadata ?? serializeJson({
      [HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]: messageEnvelope(normalized) as unknown as JsonValue,
    }) }),
  })
  // The Core decoder owns these deeply immutable values. Mutable callers still
  // cross parseMessage above and cannot reuse an earlier encoded projection.
  if (!display && !packImages) encodedMessages.set(normalized, { sessionId: normalizedSessionId, row })
  return { normalized, row }
}

export function encodeHarnessMessageToHbsDbMessage(
  sessionId: string,
  message: Readonly<HarnessMessage>,
): DbMessage {
  return encodeNormalizedHarnessMessageToHbsDbMessage(sessionId, message).row
}

/**
 * Derive the complete Renderer-facing message read model from the authoritative
 * Core transcript. The reserved envelope on every row remains unchanged and is
 * the only source used by the inverse codec; tool settlement and attachments
 * below are deliberately disposable HBS projections.
 */
export function projectHarnessTranscriptToHbsDbMessages(
  sessionId: string,
  transcript: readonly HarnessMessage[],
): readonly DbMessage[] {
  if (!Array.isArray(transcript)) throw codecError('transcript must be an array.')
  const encodedRows: DbMessage[] = []
  const messages: HarnessMessage[] = []
  for (const message of transcript) {
    const encoded = encodeNormalizedHarnessMessageToHbsDbMessage(sessionId, message)
    encodedRows.push(encoded.row)
    messages.push(encoded.normalized)
  }
  return projectNormalizedHarnessTranscriptToHbsDbMessages(encodedRows, messages)
}

/**
 * Hot read-path variant for rows that have already crossed the strict inverse
 * codec. Avoids serializing those messages only to parse the same envelopes
 * again. Renderer projections request the live `display` tool results; storage
 * verification requests `durable`, because persisted rows retain their original encoding.
 */
export function projectDecodedHarnessTranscriptToHbsDbMessages(
  sessionId: string,
  transcript: readonly HarnessMessage[],
  toolResults: 'display' | 'display-deferred' | 'durable',
): readonly DbMessage[] {
  if (!Array.isArray(transcript)) throw codecError('transcript must be an array.')
  const encodedRows = Array.from(transcript, (message) => (
    encodeNormalizedHarnessMessageToHbsDbMessage(sessionId, message, undefined, toolResults !== 'durable').row
  ))
  return projectNormalizedHarnessTranscriptToHbsDbMessages(
    encodedRows,
    transcript,
    toolResults === 'durable' ? projectDurableToolResult : (message) => {
      const reference = message.toolResult!
      if (toolResults === 'display-deferred' && reference.status === 'completed' && !readHarnessNestedToolSource(message)) {
        const precomputed = projectedDeferredToolMessages.get(message)
        if (precomputed && precomputed.toolName === reference.toolName) {
          const displayJson = readToolCallDisplayJsonFromMetadata(message.metadata)
          return {
            result: precomputed.preview,
            resultReadbackVersion: precomputed.resultReadbackVersion,
            ...(displayJson === undefined ? {} : { displayJson }),
          }
        }
        const { result, displayJson } = projectDurableToolResult(message)
        const deferred = result ? splitRendererToolResult(reference.toolName, result) : undefined
        const preview = deferred?.preview()
        if (preview && result && preservesRendererToolResultShape(preview)) return {
          result: preview,
          resultReadbackVersion: hashRendererToolResult(reference.toolName, result),
          ...(displayJson === undefined ? {} : { displayJson }),
        }
      }
      const { result, displayJson } = projectCoreToolResultForDisplay({
        status: reference.status,
        content: message.content,
        metadata: message.metadata,
      })
      return { result, ...(displayJson === undefined ? {} : { displayJson }) }
    },
    undefined, toolResults !== 'durable',
  )
}

/** Produces the same durable projection with image slots already packed for SQLite. */
export function projectHarnessMessagesForStorage(
  sessionId: string,
  messages: readonly HarnessMessage[],
  targetId: string,
  batch: SessionImageWriteBatch,
) {
  let blobs: ReadonlyMap<string, Buffer> | undefined
  const pack: StorageImageProjection = {
    batch,
    fields(message, attachments) {
      const fields = batch.packFields(messageEnvelope(message), attachments)
      if (message.id === targetId) blobs = fields.blobs
      return { metadata: serializeJson(fields.metadata as unknown as JsonValue), attachments: fields.attachments }
    },
  }
  const encoded = messages.map(message => encodeNormalizedHarnessMessageToHbsDbMessage(sessionId, message, pack).row)
  const rows = messages.length === 1 ? encoded : projectNormalizedHarnessTranscriptToHbsDbMessages(encoded, messages, projectDurableToolResult, pack)
  const row = rows.find(value => value.id === targetId)
  if (!row || !blobs) throw codecError('missing image projection owner.')
  return { row, blobs }
}

function projectNormalizedHarnessTranscriptToHbsDbMessages(
  encodedRows: readonly DbMessage[],
  messages: readonly HarnessMessage[],
  projectToolResult: (message: Readonly<HarnessMessage>) => Pick<
    HbsToolCallProjection, 'result' | 'displayJson' | 'resultReadbackVersion'
  > = projectDurableToolResult,
  packImages?: StorageImageProjection,
  display = false,
): readonly DbMessage[] {
  // The encoder already produced each standalone row. Only assistant owners with
  // a settlement or nested call need their disposable fields rebuilt.
  const updatedCalls = new Map<number, HbsToolCallProjection[]>()
  const updatedAttachments = new Map<number, HbsImageAttachmentProjection[]>()
  const callsForOwner = (index: number) => {
    const previous = updatedCalls.get(index)
    if (previous) return previous
    const calls = projectToolCallValues(messages[index]!.toolCalls)
    if (!calls) throw codecError('tool projection owner has no calls.')
    updatedCalls.set(index, calls)
    return calls
  }
  const pendingCalls = new Map<string, Readonly<{
    ownerIndex: number
    callIndex: number
    toolName: string
  }>>()
  const forwardedAttachments = new Map<string, Set<string>>()
  const nestedSegments = new Map<number, Array<{ type: 'tool'; toolCallId: string }>>()
  const attachmentKey = (value: HbsImageAttachmentProjection) => JSON.stringify([value.type, value.mimeType ?? null, value.content ?? value.imageReadbackDigest ?? null, value.source ?? null])

  messages.forEach((message, messageIndex) => {
    const result = message.toolResult
    if (result) {
      const pending = pendingCalls.get(result.callId)
      if (!pending) {
        throw codecError(`tool result ${JSON.stringify(result.callId)} has no pending assistant owner.`)
      }
      if (pending.toolName !== result.toolName) {
        throw codecError(`tool result ${JSON.stringify(result.callId)} changed its tool name.`)
      }
      const ownerCalls = callsForOwner(pending.ownerIndex)
      const ownerCall = ownerCalls[pending.callIndex]
      if (!ownerCall
          || ownerCall.id !== result.callId
          || ownerCall.name !== result.toolName
          || ownerCall.status !== 'pending') {
        throw codecError(`tool result ${JSON.stringify(result.callId)} has an invalid projection owner.`)
      }
      ownerCalls[pending.callIndex] = Object.freeze({
        ...ownerCall,
        status: result.status === 'completed' ? 'completed' : 'failed',
        ...projectToolResult(message),
      })
      const resultAttachments = projectAttachmentValues(message.content, message.metadata, packImages?.batch, display)
      const childSource = readHarnessNestedToolSource(message)
      if (childSource) {
        const retained = forwardedAttachments.get(childSource.parentCallId) ?? new Set<string>()
        for (const attachment of resultAttachments) retained.add(attachmentKey(attachment))
        forwardedAttachments.set(childSource.parentCallId, retained)
      }
      const alreadyForwarded = forwardedAttachments.get(result.callId)
      if (resultAttachments.length) {
        const owner = messages[pending.ownerIndex]!
        const attachments = updatedAttachments.get(pending.ownerIndex) ?? [...projectAttachmentValues(owner.content, owner.metadata, packImages?.batch, display)]
        for (const attachment of resultAttachments) {
          if (!alreadyForwarded?.has(attachmentKey(attachment))) attachments.push(attachment)
        }
        updatedAttachments.set(pending.ownerIndex, attachments)
      }
      forwardedAttachments.delete(result.callId)
      pendingCalls.delete(result.callId)
    }

    if (message.role !== 'assistant' || !message.toolCalls?.length) return
    const parentCallId = readHarnessNestedToolSource(message)?.parentCallId
    const parent = parentCallId === undefined ? undefined : pendingCalls.get(parentCallId)
    const children = parent ? projectToolCallValues(message.toolCalls) : undefined
    const batchCallIds = new Set<string>()
    message.toolCalls.forEach((call, callIndex) => {
      if (batchCallIds.has(call.id)) {
        throw codecError(`assistant tool batch repeats call id ${JSON.stringify(call.id)}.`)
      }
      batchCallIds.add(call.id)
      if (pendingCalls.has(call.id)) {
        throw codecError(`assistant tool batch reuses pending call id ${JSON.stringify(call.id)}.`)
      }
      const ownerIndex = parent?.ownerIndex ?? messageIndex
      let ownerCallIndex = callIndex
      if (children) {
        const ownerCalls = callsForOwner(ownerIndex)
        ownerCallIndex = ownerCalls.length
        ownerCalls.push({ ...children[callIndex]!, parentCallId })
        if (encodedRows[ownerIndex]!.segments) {
          const segments = nestedSegments.get(ownerIndex) ?? []
          segments.push({ type: 'tool', toolCallId: call.id })
          nestedSegments.set(ownerIndex, segments)
        }
      }
      pendingCalls.set(call.id, Object.freeze({
        ownerIndex,
        callIndex: ownerCallIndex,
        toolName: call.name,
      }))
    })
  })

  if (updatedCalls.size === 0) return Object.freeze(encodedRows)
  const rows = [...encodedRows]
  for (const [index, calls] of updatedCalls) {
    const row = encodedRows[index]!
    const attachments = updatedAttachments.get(index)
    const segments = nestedSegments.get(index)
    rows[index] = Object.freeze({
      ...row,
      toolCalls: serializeToolCalls(calls)!,
      ...(attachments?.length ? packImages?.fields(messages[index]!, attachments) ?? { attachments: serializeAttachments(attachments)! } : {}),
      ...(segments ? { segments: JSON.stringify([...JSON.parse(row.segments!) as unknown[], ...segments]) } : {}),
    })
  }
  return Object.freeze(rows)
}

type StoredEnvelopeRow = Pick<DbMessage, 'id' | 'role' | 'timestamp' | 'metadata'> & Partial<Pick<DbMessage, 'sessionId'>>

export function decodeHarnessMessageFromHbsDbMessage<Row extends StoredEnvelopeRow>(row: Readonly<Row>): HarnessMessage {
  return decodeVerifiedHarnessMessage(row)
}

export function decodeVerifiedHarnessMessage<Row extends StoredEnvelopeRow>(
  row: Readonly<Row>,
  verified?: ReturnType<typeof readSessionImageEnvelope>,
): HarnessMessage {
  if (!isRecord(row) || typeof row.metadata !== 'string') {
    throw codecError('row metadata does not contain the reserved envelope.')
  }
  let metadata: unknown
  try {
    metadata = verified ? verified.metadata : JSON.parse(row.metadata) as unknown
  } catch {
    throw codecError('row metadata is not valid JSON.')
  }
  if (
    !isRecord(metadata)
    || !Object.hasOwn(metadata, HBS_HARNESS_CORE_MESSAGE_METADATA_KEY)
    || metadata[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY] === undefined
  ) {
    throw codecError('row metadata does not contain the reserved envelope.')
  }
  const envelope = parseEnvelope(metadata[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY])
  const part = Array.isArray(envelope.content) && envelope.content.length === 1 ? envelope.content[0] : undefined
  if ((row.role === 'user' || row.role === 'assistant') && Object.keys(envelope).length === 2
      && isRecord(part) && part.type === 'text' && typeof part.text === 'string' && Object.keys(part).length === 2) {
    let message: HarnessMessage
    try {
      message = decodeHarnessTextMessage(row.id, row.role, part.text, row.timestamp)
    } catch (cause) {
      throw codecError(cause instanceof Error ? cause.message : 'message is invalid.')
    }
    if (typeof row.sessionId === 'string') {
      // Build the expected projection entirely from the envelope. A full mixed
      // transcript read still checks every stored display field and its lineage.
      const projected = Object.freeze({
        id: message.id, sessionId: row.sessionId, role: message.role, content: part.text,
        timestamp: message.createdAt, isComplete: true, metadata: JSON.stringify({
          [HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]: { schemaVersion: 1, content: message.content },
        }),
      })
      encodedMessages.set(message, { sessionId: row.sessionId, row: projected })
    }
    return message
  }
  const message = parseMessage({
    id: row.id,
    role: row.role,
    content: envelope.content,
    createdAt: row.timestamp,
    ...(envelope.delivery === undefined ? {} : { delivery: envelope.delivery }),
    ...(envelope.reasoning === undefined ? {} : { reasoning: envelope.reasoning }),
    ...(envelope.assistantParts === undefined ? {} : { assistantParts: envelope.assistantParts }),
    ...(envelope.providerActivities === undefined ? {} : { providerActivities: envelope.providerActivities }),
    ...(envelope.outcome === undefined ? {} : { outcome: envelope.outcome }),
    ...(envelope.modelVisibility === undefined ? {} : { modelVisibility: envelope.modelVisibility }),
    ...(envelope.providerContinuation === undefined ? {} : { providerContinuation: envelope.providerContinuation }),
    ...(envelope.finishReason === undefined ? {} : { finishReason: envelope.finishReason }),
    ...(envelope.modelMetadata === undefined ? {} : { modelMetadata: envelope.modelMetadata }),
    ...(envelope.finalOutput === undefined ? {} : { finalOutput: envelope.finalOutput }),
    ...(envelope.toolCalls === undefined ? {} : { toolCalls: envelope.toolCalls }),
    ...(envelope.toolResult === undefined ? {} : { toolResult: envelope.toolResult }),
    ...(envelope.metadata === undefined ? {} : { metadata: envelope.metadata }),
  })
  if (verified) for (const [index, digest] of verified.digests) {
    const part = message.content[index]
    if (part?.type === 'image') rememberVerifiedImageDigest(part, digest)
  }
  const digests = readProjectedImageDigests(row)
  if (digests) for (const [index, digest] of digests) projectedImageDigests.set(message.content[index]!, digest)
  const deferredTool = readProjectedDeferredToolResult(row)
  if (deferredTool) projectedDeferredToolMessages.set(message, deferredTool)
  return message
}
