// SPDX-License-Identifier: MPL-2.0
import { VOICE_DELEGATED_TURN_METADATA_KEY, type readVoiceDelegatedTurnMetadata } from '@shared/contracts/voiceRouting'
import {
  cloneFrozenJsonValue,
  isJsonObject,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import {
  normalizeProviderMessageMetadata,
  type ProviderMessageMetadata,
} from '@shared/providers/messageMetadata'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY, readChatAttachmentAnnotationIds, type ChatUserTurnDraftAttachment, type ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { CHAT_USER_TURN_ATTACHMENT_SOURCES_METADATA_KEY, readChatAttachmentSource, type ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { createHbsUserFileAttachmentsMetadata, HBS_USER_FILE_ATTACHMENTS_METADATA_KEY } from './hbs-user-file-attachments'

export const HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY = 'hbsPresentationV1'
export const CHAT_CALLER_TOOL_SELECTION_METADATA_KEY = 'hbsCallerToolSelectionV1'
export const HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY =
  'hbsProviderMessageMetadataV1'

const HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_SCHEMA_VERSION = 1

const MAX_IDENTITY_CHARACTERS = 512
const MAX_LABEL_CHARACTERS = 1_024
const USER_ONLY_PRESENTATION_KEYS = ['displayContent'] as const
const ASSISTANT_ONLY_PRESENTATION_KEYS = [
  'backendType',
  'modelId',
  'modelLabel',
  'providerLabel',
] as const

export type HbsHarnessCorePresentation = Readonly<{
  schemaVersion: 1
  role: 'user' | 'assistant'
  displayContent?: string
  requestId?: string
  userMessageId?: string
  backendType?: string | null
  modelId?: string | null
  modelLabel?: string | null
  providerLabel?: string | null
}>

function optionalString(
  value: string | null | undefined,
  label: string,
  maxCharacters: number | undefined,
  allowNull: true,
): string | null | undefined
function optionalString(
  value: string | null | undefined,
  label: string,
  maxCharacters: number | undefined,
  allowNull?: false,
): string | undefined
function optionalString(
  value: string | null | undefined,
  label: string,
  maxCharacters: number | undefined,
  allowNull = false,
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) {
    return allowNull ? null : undefined
  }
  if (typeof value !== 'string' || (maxCharacters !== undefined && value.length > maxCharacters) || value.includes('\0')) {
    throw new TypeError(`${label} is invalid.`)
  }
  return value
}

function createMetadata(presentation: HbsHarnessCorePresentation): JsonObject {
  return Object.freeze({
    [HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY]: cloneFrozenJsonValue(
      presentation as unknown as JsonObject,
    ),
  })
}

export function createHbsHarnessCoreUserMetadata(input: Readonly<{
  displayContent: string
  delegated?: ReturnType<typeof readVoiceDelegatedTurnMetadata>
  requestId?: string
  userMessageId?: string
  quotes?: readonly ChatUserTurnDraftQuote[]
  attachments?: readonly (Pick<ChatUserTurnDraftAttachment, 'type' | 'name' | 'source'> & Partial<ChatUserTurnDraftAttachment>)[]
}>): JsonObject {
  const displayContent = optionalString(
    input.displayContent,
    'displayContent',
    undefined,
  )!
  const requestId = optionalString(
    input.requestId,
    'requestId',
    MAX_IDENTITY_CHARACTERS,
  )
  const userMessageId = optionalString(
    input.userMessageId,
    'userMessageId',
    MAX_IDENTITY_CHARACTERS,
  )
  const metadata = createMetadata(Object.freeze({
    schemaVersion: 1,
    role: 'user',
    displayContent,
    ...(requestId === undefined ? {} : { requestId }),
    ...(userMessageId === undefined ? {} : { userMessageId }),
  }))
  let imageIndex = 0
  const sources = (input.attachments ?? []).flatMap((attachment) => {
    if (attachment.type !== 'image') return []
    const index = imageIndex++
    return attachment.source || attachment.annotationIds ? [{ imageIndex: index, name: attachment.name,
      ...(attachment.source ? { source: attachment.source } : {}),
      ...(attachment.annotationIds ? { annotationIds: attachment.annotationIds } : {}),
    }] : []
  })
  const files = createHbsUserFileAttachmentsMetadata(input.userMessageId, input.attachments ?? [])
  return input.quotes === undefined && sources.length === 0 && !files && !input.delegated ? metadata : Object.freeze({
    ...metadata,
    ...(input.delegated ? { [VOICE_DELEGATED_TURN_METADATA_KEY]: input.delegated } : {}),
    ...(files ? { [HBS_USER_FILE_ATTACHMENTS_METADATA_KEY]: files } : {}),
    ...(input.quotes === undefined ? {} : {
      [CHAT_USER_TURN_QUOTES_METADATA_KEY]: cloneFrozenJsonValue({ schemaVersion: 1, quotes: input.quotes } as unknown as JsonObject),
    }),
    ...(sources.length ? {
      [CHAT_USER_TURN_ATTACHMENT_SOURCES_METADATA_KEY]: cloneFrozenJsonValue({ schemaVersion: 1, sources } as unknown as JsonObject),
    } : {}),
  })
}

/** Restore navigation labels without adding authority or changing Core image content. */
export function readHbsHarnessCoreAttachmentMetadata(metadata: JsonObject | undefined, imageIndex: number, name: string): { source?: ChatAttachmentSource; annotationIds?: readonly string[] } {
  const envelope = metadata?.[CHAT_USER_TURN_ATTACHMENT_SOURCES_METADATA_KEY]
  if (!isJsonObject(envelope) || envelope.schemaVersion !== 1 || !Array.isArray(envelope.sources)) return {}
  const entry = envelope.sources.find((value) => isJsonObject(value) && value.imageIndex === imageIndex && value.name === name)
  if (!isJsonObject(entry)) return {}
  const source = readChatAttachmentSource(entry.source) ?? undefined
  const annotationIds = entry.annotationIds === undefined ? undefined : readChatAttachmentAnnotationIds(entry.annotationIds)
  if (annotationIds === null) throw new TypeError('Invalid image annotation attachment association.')
  return { ...(source ? { source } : {}), ...(annotationIds ? { annotationIds } : {}) }
}

export function createHbsHarnessCoreAssistantMetadata(input: Readonly<{
  requestId?: string
  userMessageId?: string
  backendType?: string | null
  modelId?: string | null
  modelLabel?: string | null
  providerLabel?: string | null
  /** Main-admitted Provider metadata captured at the requested Core lifecycle point. */
  providerMessageMetadata?: unknown
}>): JsonObject {
  const requestId = optionalString(input.requestId, 'requestId', MAX_IDENTITY_CHARACTERS)
  const userMessageId = optionalString(
    input.userMessageId,
    'userMessageId',
    MAX_IDENTITY_CHARACTERS,
  )
  const backendType = optionalString(
    input.backendType,
    'backendType',
    MAX_LABEL_CHARACTERS,
    true,
  )
  // Presentation preserves admitted route identity and labels; UI layout owns display clipping.
  const modelId = optionalString(input.modelId, 'modelId', undefined, true)
  const modelLabel = optionalString(
    input.modelLabel,
    'modelLabel',
    undefined,
    true,
  )
  const providerLabel = optionalString(
    input.providerLabel,
    'providerLabel',
    undefined,
    true,
  )
  const metadata = createMetadata(Object.freeze({
    schemaVersion: 1,
    role: 'assistant',
    ...(requestId === undefined ? {} : { requestId }),
    ...(userMessageId === undefined ? {} : { userMessageId }),
    ...(backendType === undefined ? {} : { backendType }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(modelLabel === undefined ? {} : { modelLabel }),
    ...(providerLabel === undefined ? {} : { providerLabel }),
  }))
  const providerMessageMetadata = normalizeProviderMessageMetadata(
    input.providerMessageMetadata,
  )
  if (providerMessageMetadata === undefined) return metadata
  return Object.freeze({
    ...metadata,
    [HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY]: Object.freeze({
      schemaVersion: HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_SCHEMA_VERSION,
      metadata: cloneFrozenJsonValue(
        providerMessageMetadata as unknown as JsonObject,
      ),
    }),
  })
}

/**
 * Reads only the versioned HBS-owned Provider metadata envelope. Arbitrary
 * Core message metadata is deliberately ignored, and the shared normalizer is
 * applied again at the Renderer boundary.
 */
export function readHbsHarnessCoreProviderMessageMetadata(
  metadata: JsonObject | undefined,
): ProviderMessageMetadata | undefined {
  const value = metadata?.[HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY]
  if (
    !isJsonObject(value)
    || value.schemaVersion !== HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_SCHEMA_VERSION
    || !isJsonObject(value.metadata)
  ) {
    return undefined
  }
  return normalizeProviderMessageMetadata(value.metadata)
}

function hasForbiddenKeys(value: JsonObject, forbidden: readonly string[]): boolean {
  return forbidden.some((key) => value[key] !== undefined)
}

export function readHbsHarnessCorePresentation(
  metadata: JsonObject | undefined,
): HbsHarnessCorePresentation | undefined {
  const value = metadata?.[HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY]
  if (value === undefined) return undefined
  if (!isJsonObject(value)
      || value.schemaVersion !== 1
      || (value.role !== 'user' && value.role !== 'assistant')) {
    throw new TypeError('Invalid HBS Harness Core presentation metadata.')
  }
  const presentation = value as HbsHarnessCorePresentation
  if (presentation.role === 'user') {
    if (hasForbiddenKeys(value, ASSISTANT_ONLY_PRESENTATION_KEYS)) {
      throw new TypeError('Invalid HBS Harness Core user presentation metadata.')
    }
    optionalString(
      presentation.displayContent,
      'displayContent',
      undefined,
    )
  } else if (hasForbiddenKeys(value, USER_ONLY_PRESENTATION_KEYS)) {
    throw new TypeError('Invalid HBS Harness Core assistant presentation metadata.')
  }
  optionalString(presentation.requestId, 'requestId', MAX_IDENTITY_CHARACTERS)
  optionalString(presentation.userMessageId, 'userMessageId', MAX_IDENTITY_CHARACTERS)
  optionalString(presentation.backendType, 'backendType', MAX_LABEL_CHARACTERS, true)
  optionalString(presentation.modelId, 'modelId', undefined, true)
  optionalString(presentation.modelLabel, 'modelLabel', undefined, true)
  optionalString(presentation.providerLabel, 'providerLabel', undefined, true)
  return cloneFrozenJsonValue(value) as unknown as HbsHarnessCorePresentation
}
