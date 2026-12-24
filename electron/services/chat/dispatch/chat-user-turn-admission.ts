// SPDX-License-Identifier: MPL-2.0
import { matchesMcpRequestLine, parseComposerMcpTurnRequest } from '@shared/extensions/composerMcp'
import { parseAstraTurnOptions } from '@shared/providers/openaiAstra'
import type { ReasoningTier } from '@shared/runtime/reasoningRuntime'
import { isModelSpeedTier } from '@shared/providers/openaiServiceTier'
import type { ChatQueuedMessage } from '@shared/chat/chatTurnControl'
import { createToolSurfaceEntryContext, normalizeToolSurfaceEntryContext } from '@shared/tools/toolSurfaceScenarioActivation'
import type { DispatchChatParams } from './chat-dispatch-support'
import { boundedTrimmedString, isWellFormedUtf16, readDenseDataArray, readExactRecord } from '../composer/chat-admission-data'
import { projectAdmittedChatUserTurnModelContent } from '../composer/chat-user-turn-quote-projection'
import { createHash } from 'node:crypto'
import { readChatAttachmentSource, type ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { readChatStoredFile, type ChatStoredFile } from '@shared/chat/chatStoredFile'
import { verifyChatStoredFile } from '../../persistence/chat-stored-file'
import {
  CHAT_USER_TURN_FILE_MAX_BYTES,
  CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES,
  CHAT_USER_TURN_ATTACHMENT_MIME_TYPE_MAX_BYTES,
} from '@shared/chat/chatUserTurnAttachmentLimits'
export {
  CHAT_USER_TURN_ATTACHMENT_MAX_COUNT,
  CHAT_USER_TURN_FILE_MAX_BYTES,
  CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES,
  CHAT_USER_TURN_ATTACHMENT_MIME_TYPE_MAX_BYTES,
} from '@shared/chat/chatUserTurnAttachmentLimits'

import {
  CHAT_USER_TURN_DRAFT_VERSION,
  type ChatUserTurnDraft,
  readChatAttachmentAnnotationIds,
  type ChatUserTurnDraftAttachment,
} from '@shared/chat/chatUserTurnDraft'
import {
  CONVERSATION_CONTEXT_VERSION,
  type ConversationContextMetadata,
  type ConversationDomainContext,
  type ConversationDomainObject,
  type ConversationLifecycle,
  type ConversationObjectRef,
  type ConversationRuntimeProfile,
  type ConversationWorkspaceScope,
} from '@shared/chat/conversationContext'
import {
  RUNTIME_PROMPT_IMAGE_MAX_BYTES,
  RUNTIME_PROMPT_IMAGE_MAX_COUNT,
  RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES,
  runtimePromptImageBase64ByteLength,
} from '@shared/runtime/context/runtimePromptImage'
import {
  projectProviderPromptImagesFromAttachments,
  ProviderPromptImageProjectionError,
  verifyProviderPromptImageAttachment,
} from '../../providers/assets/provider-prompt-image'
import {
  normalizeRendererChatUserTurnQuotes,
  type ChatUserTurnQuoteAdmissionFailureReason,
  type ChatUserTurnQuoteFingerprintProjection,
  type NormalizedChatUserTurnQuote,
} from '../composer/chat-user-turn-quote-admission'

export type {
  ChatUserTurnQuoteFingerprintProjection,
  NormalizedChatUserTurnQuote,
} from '../composer/chat-user-turn-quote-admission'

export const CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES = 512


const USER_TURN_KEYS = new Set(['version', 'messageId', 'displayContent', 'quotes', 'attachments'])
const EXISTING_USER_TURN_KEYS = new Set(['messageId', 'displayContent'])
const ATTACHMENT_KEYS = new Set(['type', 'name', 'mimeType', 'content', 'storedFile', 'source', 'annotationIds'])
const CONTEXT_KEYS = new Set([
  'version',
  'channel',
  'surface',
  'interactionKind',
  'workspace',
  'objectRefs',
  'domainContext',
  'runtimeProfile',
  'lifecycle',
  'createdAt',
  'updatedAt',
])
const WORKSPACE_KEYS = new Set([
  'id',
  'name',
  'path',
  'branch',
  'kind',
  'basePath',
  'baseWorkspaceId',
  'isGitRepo',
])
const OBJECT_REF_KEYS = new Set([
  'kind',
  'ref',
  'id',
  'path',
  'title',
  'workspacePath',
  'parentRef',
  'runId',
  'blockId',
  'blockIds',
  'source',
])
const DOMAIN_OBJECT_KEYS = new Set([
  'kind',
  'ref',
  'id',
  'path',
  'title',
  'runId',
  'blockId',
  'blockIds',
])
const DOMAIN_CONTEXT_KEYS = new Set([
  'domain',
  'surfaceView',
  'roleHint',
  'activeObject',
  'activeObjectRef',
  'relatedObjectRefs',
  'tools',
])
const RUNTIME_PROFILE_KEYS = new Set([
  'backendType',
  'model',
  'thinkingTier',
  'thinkingDisplayMode',
  'useWorktree',
  'execEnvironment',
])
const LIFECYCLE_KEYS = new Set(['kind', 'promotable', 'promotedAt', 'expiresAt'])

const CONVERSATION_CHANNELS = new Set(['general.chat', 'document.selection', 'plan.selection'])
const CONVERSATION_SURFACES = new Set([
  'full-chat',
  'floating-window',
  'surface-side-panel',
  'inline-preview',
])
const CONVERSATION_INTERACTION_KINDS = new Set(['general', 'local-temporary'])
const CONVERSATION_DOMAINS = new Set([
  'chat',
  'documents',
  'files',
  'plan',
  'runtime',
  'workspace',
  'agent',
  'settings',
  'trash',
])
const CONVERSATION_LIFECYCLE_KINDS = new Set(['session', 'ephemeral'])

export type Sha256Digest = `sha256:${string}`

export type ChatUserTurnAdmissionFailureReason =
  | 'chat_user_turn_invalid_shape'
  | 'chat_user_turn_identity_invalid'
  | 'chat_user_turn_content_invalid'
  | 'chat_user_turn_attachment_count_exceeded'
  | 'chat_user_turn_attachment_invalid'
  | 'chat_user_turn_attachment_too_large'
  | 'chat_user_turn_attachment_total_bytes_exceeded'
  | 'chat_user_turn_image_invalid'
  | ChatUserTurnQuoteAdmissionFailureReason

export type NormalizedChatUserTurnAttachment = Readonly<ChatUserTurnDraftAttachment>

export type ChatUserTurnAttachmentFingerprintProjection = Readonly<{
  type: ChatUserTurnDraftAttachment['type']
  name: string
  mimeType?: string
  byteLength: number
  contentSha256: Sha256Digest
  source?: ChatAttachmentSource
  annotationIds?: readonly string[]
}>

export type ChatUserTurnAdmissionFingerprintProjection = Readonly<{
  version: typeof CHAT_USER_TURN_DRAFT_VERSION
  messageId: string
  displayContentByteLength: number
  displayContentSha256: Sha256Digest
  quotes: readonly ChatUserTurnQuoteFingerprintProjection[]
  attachments: readonly ChatUserTurnAttachmentFingerprintProjection[]
}>

export type RendererChatUserTurnAdmission = Readonly<{
  version: typeof CHAT_USER_TURN_DRAFT_VERSION
  messageId: string
  displayContent: string
  quotes: readonly NormalizedChatUserTurnQuote[]
  attachments: readonly NormalizedChatUserTurnAttachment[]
  admissionDigest: Sha256Digest
  fingerprintProjection: ChatUserTurnAdmissionFingerprintProjection
}>

export type ChatUserTurnAdmissionNormalizationResult =
  | Readonly<{ ok: true; admission: RendererChatUserTurnAdmission }>
  | Readonly<{ ok: false; reasonCode: ChatUserTurnAdmissionFailureReason; message?: string }>

export type RendererExistingUserTurnClaimNormalizationResult =
  | Readonly<{
      ok: true
      claim: Readonly<{ messageId: string; displayContent: string }>
    }>
  | Readonly<{ ok: false; reasonCode: ChatUserTurnAdmissionFailureReason; message?: string }>

export type CapturedConversationContextFailureReason = 'captured_conversation_context_invalid'

export type CapturedConversationContextFingerprintProjection = Readonly<{
  version: typeof CONVERSATION_CONTEXT_VERSION
  byteLength: number
  contextSha256: Sha256Digest
}>

export type NormalizedRendererCapturedConversationContext = Readonly<{
  context: ConversationContextMetadata
  contextDigest: Sha256Digest
  fingerprintProjection: CapturedConversationContextFingerprintProjection
}>

export type CapturedConversationContextNormalizationResult =
  | Readonly<{ ok: true; normalized?: NormalizedRendererCapturedConversationContext }>
  | Readonly<{ ok: false; reasonCode: CapturedConversationContextFailureReason }>

type PrevalidatedAttachment = Readonly<{
  type: ChatUserTurnDraftAttachment['type']
  name: string
  mimeType?: string
  content: string
  storedFile?: ChatStoredFile
  source?: ChatAttachmentSource
  annotationIds?: readonly string[]
}>

function failure(
  reasonCode: ChatUserTurnAdmissionFailureReason,
): Readonly<{ ok: false; reasonCode: ChatUserTurnAdmissionFailureReason; message?: string }> {
  return Object.freeze({ ok: false as const, reasonCode })
}

function imageFailureMessage(name: string, code: ProviderPromptImageProjectionError['code']): string {
  const reasons: Record<ProviderPromptImageProjectionError['code'], string> = {
    provider_prompt_image_attachments_invalid: '图片附件无效，请重新添加。',
    provider_prompt_image_base64_invalid: '图片数据不完整或编码无效，请重新添加。',
    provider_prompt_image_count_exceeded: `每次最多发送 ${RUNTIME_PROMPT_IMAGE_MAX_COUNT} 张图片，请分批发送。`,
    provider_prompt_image_total_bytes_exceeded: `图片合计超过 ${RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES / 1024 / 1024} MiB，请分批发送。`,
    provider_prompt_image_mime_mismatch: '声明的图片格式与文件内容不符，请核对文件类型或重新导出。',
    provider_image_empty: '文件为空，请重新选择。',
    provider_image_too_large: `图片超过 ${RUNTIME_PROMPT_IMAGE_MAX_BYTES / 1024 / 1024} MiB，请缩小后再发送。`,
    provider_image_format_unsupported: '格式不受支持，请使用 PNG、JPEG、GIF 或 WebP。',
    provider_image_truncated: '数据被截断，请重新获取完整文件。',
    provider_image_dimensions_invalid: '尺寸无效，请重新导出。',
    provider_image_decode_failed: '无法解码，请重新导出为 PNG 或 JPEG。',
  }
  return `图片「${name.replace(/[\u0000-\u001f\u007f]/gu, ' ')}」${reasons[code]}`
}

/** Validate new image submissions before committing the queue. Replays stay synchronous. */
export async function verifyRendererChatTurnImages(attachments: unknown) {
  const values = readDenseDataArray(attachments)
  if (!values) return
  let count = 0
  let bytes = 0
  for (const [imageAttachmentIndex, value] of values.entries()) {
    const image = normalizeAttachmentShell(value)
    if (!image || image.type !== 'image') continue
    const reject = (code: ProviderPromptImageProjectionError['code']) => ({
      ok: false as const, imageAttachmentIndex, error: imageFailureMessage(image.name, code),
    })
    if (++count > RUNTIME_PROMPT_IMAGE_MAX_COUNT) return reject('provider_prompt_image_count_exceeded')
    const size = Buffer.byteLength(image.content, 'base64')
    if (!size) return reject('provider_image_empty')
    if (size > RUNTIME_PROMPT_IMAGE_MAX_BYTES) return reject('provider_image_too_large')
    bytes += size
    if (bytes > RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES) return reject('provider_prompt_image_total_bytes_exceeded')
    try { await verifyProviderPromptImageAttachment(image) }
    catch (error) {
      if (error instanceof ProviderPromptImageProjectionError) return reject(error.code)
      throw error
    }
  }
}

function contextFailure(
  reasonCode: CapturedConversationContextFailureReason,
): CapturedConversationContextNormalizationResult {
  return Object.freeze({ ok: false as const, reasonCode })
}

function utf8ByteLength(value: string): number | null {
  return isWellFormedUtf16(value) ? Buffer.byteLength(value, 'utf8') : null
}

function canonicalBase64File(value: unknown): Readonly<{
  content: string
  byteLength: number
  digest: Sha256Digest
}> | null {
  if (typeof value !== 'string') return null
  if (
    value.length % 4 !== 0
    || value.length > Math.ceil(CHAT_USER_TURN_FILE_MAX_BYTES / 3) * 4
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)
  ) return null
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const byteLength = (value.length / 4) * 3 - padding
  if (byteLength > CHAT_USER_TURN_FILE_MAX_BYTES) return null
  const buffer = Buffer.from(value, 'base64')
  try {
    if (buffer.byteLength !== byteLength || buffer.toString('base64') !== value) return null
    return Object.freeze({
      content: value,
      byteLength,
      digest: sha256(buffer),
    })
  } finally {
    buffer.fill(0)
  }
}

function sha256(value: string | Buffer): Sha256Digest {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    return `{${entries.join(',')}}`
  }
  throw new Error('unsupported canonical JSON value')
}

function frozenArray<T>(values: readonly T[]): T[] {
  return Object.freeze([...values]) as T[]
}

function normalizeAttachmentShell(value: unknown): PrevalidatedAttachment | null {
  const record = readExactRecord(value, ATTACHMENT_KEYS, ['type', 'name', 'content'])
  if (!record || (record.type !== 'image' && record.type !== 'file')) return null
  const name = typeof record.name === 'string' && isWellFormedUtf16(record.name)
    ? record.name.trim() : null
  if (!name || typeof record.content !== 'string') return null
  const storedFile = record.storedFile === undefined ? undefined : readChatStoredFile(record.storedFile)
  if (storedFile === null || storedFile && (record.type !== 'file' || record.content !== '')) return null
  let mimeType: string | undefined
  const source = record.source === undefined ? undefined : readChatAttachmentSource(record.source)
  if (source === null) return null
  const annotationIds = record.annotationIds === undefined ? undefined : readChatAttachmentAnnotationIds(record.annotationIds)
  if (annotationIds === null || annotationIds?.some((id) => !isWellFormedUtf16(id))) return null
  if (record.mimeType !== undefined) {
    const candidate = boundedTrimmedString(
      record.mimeType,
      CHAT_USER_TURN_ATTACHMENT_MIME_TYPE_MAX_BYTES,
    )
    if (!candidate || /[\u0000-\u001f\u007f]/u.test(candidate)) return null
    const normalizedMimeType = candidate.toLowerCase()
    if (
      (utf8ByteLength(normalizedMimeType) ?? Number.POSITIVE_INFINITY)
      > CHAT_USER_TURN_ATTACHMENT_MIME_TYPE_MAX_BYTES
    ) return null
    mimeType = normalizedMimeType
  }
  return Object.freeze({
    type: record.type,
    name,
    ...(mimeType ? { mimeType } : {}),
    content: record.content,
    ...(storedFile ? { storedFile } : {}),
    ...(source ? { source: Object.freeze(source) } : {}),
    ...(annotationIds ? { annotationIds } : {}),
  })
}

/**
 * Strictly copies and validates a Renderer-authored user turn. The returned
 * fingerprint projection contains no display text or attachment bytes.
 */
export function normalizeRendererChatUserTurnDraft(
  input: unknown,
): ChatUserTurnAdmissionNormalizationResult {
  try {
    const record = readExactRecord(
      input,
      USER_TURN_KEYS,
      ['version', 'messageId', 'displayContent'],
    )
    if (!record || record.version !== CHAT_USER_TURN_DRAFT_VERSION) {
      return failure('chat_user_turn_invalid_shape')
    }
    const messageId = boundedTrimmedString(record.messageId, CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES)
    if (!messageId || messageId !== record.messageId) {
      return failure('chat_user_turn_identity_invalid')
    }
    if (typeof record.displayContent !== 'string') {
      return failure('chat_user_turn_content_invalid')
    }
    const displayContentByteLength = utf8ByteLength(record.displayContent)
    if (displayContentByteLength === null) {
      return failure('chat_user_turn_content_invalid')
    }
    const normalizedQuotes = normalizeRendererChatUserTurnQuotes(record.quotes)
    if (!normalizedQuotes.ok) return failure(normalizedQuotes.reasonCode)

    const rawAttachments = record.attachments === undefined
      ? Object.freeze([]) as readonly unknown[]
      : readDenseDataArray(record.attachments)
    if (!rawAttachments) return failure('chat_user_turn_attachment_invalid')
    if (!record.displayContent.trim() && rawAttachments.length === 0
      && !normalizedQuotes.normalized.quotes.some((quote) => quote.text.trim() || quote.annotation?.note.trim())) {
      return failure('chat_user_turn_content_invalid')
    }

    const shells: PrevalidatedAttachment[] = []
    const annotationIds = new Set(normalizedQuotes.normalized.quotes.flatMap((quote) => quote.annotation?.id ? [quote.annotation.id] : []))
    for (const candidate of rawAttachments) {
      const shell = normalizeAttachmentShell(candidate)
      if (!shell) return failure('chat_user_turn_attachment_invalid')
      if (shell.annotationIds?.some((id) => !annotationIds.has(id))) return failure('chat_user_turn_attachment_invalid')
      shells.push(shell)
    }

    const imageShells = shells.filter((attachment) => attachment.type === 'image')
    if (imageShells.length > RUNTIME_PROMPT_IMAGE_MAX_COUNT) {
      return { ok: false, reasonCode: 'chat_user_turn_image_invalid',
        message: imageFailureMessage(imageShells[RUNTIME_PROMPT_IMAGE_MAX_COUNT]!.name, 'provider_prompt_image_count_exceeded') }
    }
    let providerImages
    try {
      providerImages = projectProviderPromptImagesFromAttachments(imageShells)
    } catch (error) {
      if (error instanceof ProviderPromptImageProjectionError) {
        const image = imageShells[error.imageIndex ?? 0]
        return { ok: false, reasonCode: 'chat_user_turn_image_invalid',
          message: imageFailureMessage(image?.name ?? '未命名', error.code) }
      }
      throw error
    }

    const attachments: NormalizedChatUserTurnAttachment[] = []
    const attachmentProjections: ChatUserTurnAttachmentFingerprintProjection[] = []
    let imageIndex = 0
    let totalBytes = 0
    for (const shell of shells) {
      if (shell.type === 'image') {
        const image = providerImages[imageIndex]
        imageIndex += 1
        const byteLength = runtimePromptImageBase64ByteLength(image.data)
        if (
          byteLength === null
          || byteLength > RUNTIME_PROMPT_IMAGE_MAX_BYTES
          || !image.sha256
        ) return failure('chat_user_turn_image_invalid')
        totalBytes += byteLength
        if (totalBytes > CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES) {
          return failure('chat_user_turn_attachment_total_bytes_exceeded')
        }
        const attachment = Object.freeze({
          type: 'image' as const,
          name: shell.name,
          mimeType: image.mediaType,
          content: image.data,
          ...(shell.source ? { source: shell.source } : {}),
          ...(shell.annotationIds ? { annotationIds: shell.annotationIds } : {}),
        })
        attachments.push(attachment)
        attachmentProjections.push(Object.freeze({
          type: 'image' as const,
          name: attachment.name,
          mimeType: attachment.mimeType,
          byteLength,
          contentSha256: image.sha256 as Sha256Digest,
          ...(shell.source ? { source: shell.source } : {}),
          ...(shell.annotationIds ? { annotationIds: shell.annotationIds } : {}),
        }))
        continue
      }

      if (shell.storedFile) {
        try { verifyChatStoredFile(shell.storedFile) }
        catch { return failure('chat_user_turn_attachment_invalid') }
      }
      const file = shell.storedFile
        ? { content: '', byteLength: shell.storedFile.byteLength, digest: shell.storedFile.sha256 }
        : canonicalBase64File(shell.content)
      if (!file) {
        const encodedLimit = Math.ceil(CHAT_USER_TURN_FILE_MAX_BYTES / 3) * 4
        return failure(shell.content.length > encodedLimit
          ? 'chat_user_turn_attachment_too_large'
          : 'chat_user_turn_attachment_invalid')
      }
      if (!shell.storedFile) totalBytes += file.byteLength
      if (totalBytes > CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES) {
        return failure('chat_user_turn_attachment_total_bytes_exceeded')
      }
      const attachment = Object.freeze({
        type: 'file' as const,
        name: shell.name,
        ...(shell.mimeType ? { mimeType: shell.mimeType } : {}),
        content: file.content,
        ...(shell.storedFile ? { storedFile: Object.freeze(shell.storedFile) } : {}),
        ...(shell.source ? { source: shell.source } : {}),
        ...(shell.annotationIds ? { annotationIds: shell.annotationIds } : {}),
      })
      attachments.push(attachment)
      attachmentProjections.push(Object.freeze({
        type: 'file' as const,
        name: attachment.name,
        ...(shell.source ? { source: shell.source } : {}),
        ...(shell.annotationIds ? { annotationIds: shell.annotationIds } : {}),
        ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        byteLength: file.byteLength,
        contentSha256: file.digest,
      }))
    }
    const frozenAttachments = Object.freeze(attachments)
    const frozenAttachmentProjections = Object.freeze(attachmentProjections)
    const frozenQuotes = normalizedQuotes.normalized.quotes
    const frozenQuoteProjections = normalizedQuotes.normalized.fingerprintProjections
    const fingerprintProjection: ChatUserTurnAdmissionFingerprintProjection = Object.freeze({
      version: CHAT_USER_TURN_DRAFT_VERSION,
      messageId,
      displayContentByteLength,
      displayContentSha256: sha256(record.displayContent),
      quotes: frozenQuoteProjections,
      attachments: frozenAttachmentProjections,
    })
    return Object.freeze({
      ok: true as const,
      admission: Object.freeze({
        version: CHAT_USER_TURN_DRAFT_VERSION,
        messageId,
        displayContent: record.displayContent,
        quotes: frozenQuotes,
        attachments: frozenAttachments,
        admissionDigest: sha256(canonicalJson(fingerprintProjection)),
        fingerprintProjection,
      }),
    })
  } catch {
    return failure('chat_user_turn_invalid_shape')
  }
}

/**
 * Validates only the bounded identity/display claim used by edit and resend.
 * Empty display content is valid here because Main proves the referenced
 * durable row (including attachment-only turns) before Provider dispatch.
 */
export function normalizeRendererExistingUserTurnClaim(
  input: unknown,
): RendererExistingUserTurnClaimNormalizationResult {
  try {
    const record = readExactRecord(
      input,
      EXISTING_USER_TURN_KEYS,
      ['messageId', 'displayContent'],
    )
    if (!record) return failure('chat_user_turn_invalid_shape')
    const messageId = boundedTrimmedString(record.messageId, CHAT_USER_TURN_MESSAGE_ID_MAX_BYTES)
    if (!messageId || messageId !== record.messageId) {
      return failure('chat_user_turn_identity_invalid')
    }
    if (typeof record.displayContent !== 'string' || !isWellFormedUtf16(record.displayContent)) {
      return failure('chat_user_turn_content_invalid')
    }
    return Object.freeze({
      ok: true as const,
      claim: Object.freeze({ messageId, displayContent: record.displayContent }),
    })
  } catch {
    return failure('chat_user_turn_invalid_shape')
  }
}

function contextString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && isWellFormedUtf16(value) ? value : null
}

function optionalContextString(
  record: Record<string, unknown>,
  key: string,
): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) return undefined
  return contextString(record[key])
}

function canonicalTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64 || !isWellFormedUtf16(value)) return null
  const timestamp = new Date(value)
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== value) return null
  return value
}

function normalizeStringList(value: unknown): readonly string[] | null {
  const values = readDenseDataArray(value)
  if (!values) return null
  const normalized: string[] = []
  for (const candidate of values) {
    const entry = contextString(candidate)
    if (!entry) return null
    normalized.push(entry)
  }
  return Object.freeze(normalized)
}

function normalizeWorkspace(value: unknown): ConversationWorkspaceScope | null {
  const record = readExactRecord(value, WORKSPACE_KEYS)
  if (!record) return null
  const id = optionalContextString(record, 'id')
  const name = optionalContextString(record, 'name')
  const path = optionalContextString(record, 'path')
  const branch = optionalContextString(record, 'branch')
  const basePath = optionalContextString(record, 'basePath')
  const baseWorkspaceId = Object.prototype.hasOwnProperty.call(record, 'baseWorkspaceId')
    && record.baseWorkspaceId !== undefined
    ? record.baseWorkspaceId === null
      ? null
      : contextString(record.baseWorkspaceId)
    : undefined
  if (
    id === null
    || name === null
    || path === null
    || branch === null
    || basePath === null
    || baseWorkspaceId === null && record.baseWorkspaceId !== null
    || record.kind !== undefined && record.kind !== 'main' && record.kind !== 'worktree'
    || record.isGitRepo !== undefined && typeof record.isGitRepo !== 'boolean'
  ) return null
  return Object.freeze({
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    ...(path === undefined ? {} : { path }),
    ...(branch === undefined ? {} : { branch }),
    ...(record.kind === undefined ? {} : { kind: record.kind as 'main' | 'worktree' }),
    ...(basePath === undefined ? {} : { basePath }),
    ...(baseWorkspaceId === undefined ? {} : { baseWorkspaceId }),
    ...(record.isGitRepo === undefined ? {} : { isGitRepo: record.isGitRepo }),
  })
}

function normalizeObjectRef(value: unknown): ConversationObjectRef | null {
  const record = readExactRecord(value, OBJECT_REF_KEYS, ['kind', 'ref'])
  if (!record) return null
  const kind = contextString(record.kind)
  const ref = contextString(record.ref)
  const id = optionalContextString(record, 'id')
  const path = optionalContextString(record, 'path')
  const title = optionalContextString(record, 'title')
  const workspacePath = optionalContextString(record, 'workspacePath')
  const parentRef = optionalContextString(record, 'parentRef')
  const runId = optionalContextString(record, 'runId')
  const blockId = optionalContextString(record, 'blockId')
  const source = optionalContextString(record, 'source')
  const blockIds = record.blockIds === undefined ? undefined : normalizeStringList(record.blockIds)
  if (
    !kind || !ref || id === null || path === null || title === null || workspacePath === null
    || parentRef === null || runId === null || blockId === null || source === null || blockIds === null
  ) return null
  return Object.freeze({
    kind,
    ref,
    ...(id === undefined ? {} : { id }),
    ...(path === undefined ? {} : { path }),
    ...(title === undefined ? {} : { title }),
    ...(workspacePath === undefined ? {} : { workspacePath }),
    ...(parentRef === undefined ? {} : { parentRef }),
    ...(runId === undefined ? {} : { runId }),
    ...(blockId === undefined ? {} : { blockId }),
    ...(blockIds === undefined ? {} : { blockIds: frozenArray(blockIds) }),
    ...(source === undefined ? {} : { source }),
  })
}

function normalizeObjectRefs(value: unknown): readonly ConversationObjectRef[] | null {
  const values = readDenseDataArray(value)
  if (!values) return null
  const refs: ConversationObjectRef[] = []
  for (const candidate of values) {
    const ref = normalizeObjectRef(candidate)
    if (!ref) return null
    refs.push(ref)
  }
  return Object.freeze(refs)
}

function normalizeDomainObject(value: unknown): ConversationDomainObject | null {
  const record = readExactRecord(value, DOMAIN_OBJECT_KEYS, ['kind'])
  if (!record) return null
  const kind = contextString(record.kind)
  const ref = optionalContextString(record, 'ref')
  const id = optionalContextString(record, 'id')
  const path = optionalContextString(record, 'path')
  const title = optionalContextString(record, 'title')
  const runId = optionalContextString(record, 'runId')
  const blockId = optionalContextString(record, 'blockId')
  const blockIds = record.blockIds === undefined ? undefined : normalizeStringList(record.blockIds)
  if (
    !kind || ref === null || id === null || path === null || title === null
    || runId === null || blockId === null || blockIds === null
  ) return null
  return Object.freeze({
    kind,
    ...(ref === undefined ? {} : { ref }),
    ...(id === undefined ? {} : { id }),
    ...(path === undefined ? {} : { path }),
    ...(title === undefined ? {} : { title }),
    ...(runId === undefined ? {} : { runId }),
    ...(blockId === undefined ? {} : { blockId }),
    ...(blockIds === undefined ? {} : { blockIds: frozenArray(blockIds) }),
  })
}

function normalizeDomainContext(value: unknown): ConversationDomainContext | null {
  const record = readExactRecord(value, DOMAIN_CONTEXT_KEYS, ['domain'])
  if (!record || typeof record.domain !== 'string' || !CONVERSATION_DOMAINS.has(record.domain)) {
    return null
  }
  const surfaceView = optionalContextString(record, 'surfaceView')
  const roleHint = optionalContextString(record, 'roleHint')
  const activeObject = record.activeObject === undefined
    ? undefined
    : normalizeDomainObject(record.activeObject)
  const activeObjectRef = record.activeObjectRef === undefined
    ? undefined
    : normalizeObjectRef(record.activeObjectRef)
  const relatedObjectRefs = record.relatedObjectRefs === undefined
    ? undefined
    : normalizeObjectRefs(record.relatedObjectRefs)
  const tools = record.tools === undefined ? undefined : normalizeStringList(record.tools)
  if (
    surfaceView === null || roleHint === null || activeObject === null
    || activeObjectRef === null || relatedObjectRefs === null || tools === null
  ) return null
  return Object.freeze({
    domain: record.domain as ConversationDomainContext['domain'],
    ...(surfaceView === undefined ? {} : { surfaceView }),
    ...(roleHint === undefined ? {} : { roleHint }),
    ...(activeObject === undefined ? {} : { activeObject }),
    ...(activeObjectRef === undefined ? {} : { activeObjectRef }),
    ...(relatedObjectRefs === undefined
      ? {}
      : { relatedObjectRefs: frozenArray(relatedObjectRefs) }),
    ...(tools === undefined ? {} : { tools: frozenArray(tools) }),
  })
}

function normalizeRuntimeProfile(value: unknown): ConversationRuntimeProfile | null {
  const record = readExactRecord(value, RUNTIME_PROFILE_KEYS)
  if (!record) return null
  const backendType = optionalContextString(record, 'backendType')
  const model = optionalContextString(record, 'model')
  const thinkingTier = optionalContextString(record, 'thinkingTier')
  const thinkingDisplayMode = optionalContextString(record, 'thinkingDisplayMode')
  const execEnvironment = optionalContextString(record, 'execEnvironment')
  if (
    backendType === null || model === null || thinkingTier === null
    || thinkingDisplayMode === null || execEnvironment === null
    || record.useWorktree !== undefined && typeof record.useWorktree !== 'boolean'
  ) return null
  return Object.freeze({
    ...(backendType === undefined ? {} : { backendType }),
    ...(model === undefined ? {} : { model }),
    ...(thinkingTier === undefined ? {} : { thinkingTier }),
    ...(thinkingDisplayMode === undefined ? {} : { thinkingDisplayMode }),
    ...(record.useWorktree === undefined ? {} : { useWorktree: record.useWorktree }),
    ...(execEnvironment === undefined ? {} : { execEnvironment }),
  })
}

function normalizeLifecycle(value: unknown): ConversationLifecycle | null {
  const record = readExactRecord(value, LIFECYCLE_KEYS, ['kind'])
  if (
    !record
    || typeof record.kind !== 'string'
    || !CONVERSATION_LIFECYCLE_KINDS.has(record.kind)
    || record.promotable !== undefined && typeof record.promotable !== 'boolean'
  ) return null
  const promotedAt = record.promotedAt === undefined ? undefined : canonicalTimestamp(record.promotedAt)
  const expiresAt = record.expiresAt === undefined ? undefined : canonicalTimestamp(record.expiresAt)
  if (promotedAt === null || expiresAt === null) return null
  return Object.freeze({
    kind: record.kind as ConversationLifecycle['kind'],
    ...(record.promotable === undefined ? {} : { promotable: record.promotable }),
    ...(promotedAt === undefined ? {} : { promotedAt }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  })
}

/** Strictly clones the optional top-level captured conversation context. */
export function normalizeRendererCapturedConversationContext(
  input: unknown,
): CapturedConversationContextNormalizationResult {
  if (input === undefined) return Object.freeze({ ok: true as const })
  try {
    const record = readExactRecord(
      input,
      CONTEXT_KEYS,
      ['version', 'channel', 'surface', 'lifecycle', 'createdAt', 'updatedAt'],
    )
    if (
      !record
      || record.version !== CONVERSATION_CONTEXT_VERSION
      || typeof record.channel !== 'string'
      || !CONVERSATION_CHANNELS.has(record.channel)
      || typeof record.surface !== 'string'
      || !CONVERSATION_SURFACES.has(record.surface)
      || record.interactionKind !== undefined
        && (typeof record.interactionKind !== 'string'
          || !CONVERSATION_INTERACTION_KINDS.has(record.interactionKind))
    ) return contextFailure('captured_conversation_context_invalid')

    const workspace = record.workspace === undefined ? undefined : normalizeWorkspace(record.workspace)
    const objectRefs = record.objectRefs === undefined ? undefined : normalizeObjectRefs(record.objectRefs)
    const domainContext = record.domainContext === undefined
      ? undefined
      : normalizeDomainContext(record.domainContext)
    const runtimeProfile = record.runtimeProfile === undefined
      ? undefined
      : normalizeRuntimeProfile(record.runtimeProfile)
    const lifecycle = normalizeLifecycle(record.lifecycle)
    const createdAt = canonicalTimestamp(record.createdAt)
    const updatedAt = canonicalTimestamp(record.updatedAt)
    if (
      workspace === null || objectRefs === null || domainContext === null
      || runtimeProfile === null || !lifecycle || !createdAt || !updatedAt
    ) return contextFailure('captured_conversation_context_invalid')

    const context: ConversationContextMetadata = Object.freeze({
      version: CONVERSATION_CONTEXT_VERSION,
      channel: record.channel as ConversationContextMetadata['channel'],
      surface: record.surface as ConversationContextMetadata['surface'],
      ...(record.interactionKind === undefined
        ? {}
        : { interactionKind: record.interactionKind as ConversationContextMetadata['interactionKind'] }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(objectRefs === undefined ? {} : { objectRefs: frozenArray(objectRefs) }),
      ...(domainContext === undefined ? {} : { domainContext }),
      ...(runtimeProfile === undefined ? {} : { runtimeProfile }),
      lifecycle,
      createdAt,
      updatedAt,
    })
    const serialized = canonicalJson(context)
    const byteLength = Buffer.byteLength(serialized, 'utf8')
    const contextDigest = sha256(serialized)
    const fingerprintProjection: CapturedConversationContextFingerprintProjection = Object.freeze({
      version: CONVERSATION_CONTEXT_VERSION,
      byteLength,
      contextSha256: contextDigest,
    })
    return Object.freeze({
      ok: true as const,
      normalized: Object.freeze({ context, contextDigest, fingerprintProjection }),
    })
  } catch {
    return contextFailure('captured_conversation_context_invalid')
  }
}

const CHAT_SEND_RENDERER_KEYS = Object.freeze([
  'content',
  'rawUserContent',
  'requestId',
  'userMessageId',
  'runtimeTaskNotificationClaim',
  'sessionId',
  'backendType',
  'apiProvider',
  'allowedTools',
  'toolSurfaceContext',
  'model',
  'modelLabel',
  'providerLabel',
  'thinkingTier',
  'speedTier',
  'astra',
  'mcpRequest',
  'capturedContext',
  'userTurn',
  'emitResponses',
] as const)

const CHAT_SEND_RENDERER_KEY_SET = new Set<string>(CHAT_SEND_RENDERER_KEYS)
const CHAT_SEND_AUTHORITY_KEY_PATTERN = /(?:^host|authority|permission|grant|reviewer|workspacebinding)/iu
const CHAT_REASONING_TIERS = new Set<ReasoningTier>(['off', 'low', 'mid', 'high', 'xhigh', 'max'])
const CHAT_ROUTE_VALUE_MAX_BYTES = 512

function rendererRouteUtf8ByteLength(value: string): number {
  let bytes = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
  }
  return bytes
}

function rendererRouteValue(value: unknown, maxBytes: number | null = CHAT_ROUTE_VALUE_MAX_BYTES): Readonly<{ ok: true; value?: string }> | Readonly<{ ok: false }> {
  if (value === undefined) return { ok: true }
  if (
    typeof value !== 'string'
    || !value
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/u.test(value)
    || (maxBytes !== null && rendererRouteUtf8ByteLength(value) > maxBytes)
  ) return { ok: false }
  return { ok: true, value }
}

type ChatSendProjection =
  | Readonly<{ ok: true; params: DispatchChatParams }>
  | Readonly<{ ok: false; reasonCode?: ChatUserTurnAdmissionFailureReason; message?: string }>

/**
 * IPC objects are runtime-untrusted regardless of their TypeScript type. Build
 * a fresh data-only envelope from the Renderer contract, never spread the
 * incoming object, and fail closed on continuation or authority-like fields.
 * Harmless future presentation fields are ignored for forward compatibility.
 */
export function projectRendererChatSendParams(input: unknown): ChatSendProjection {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false }
    const prototype = Object.getPrototypeOf(input)
    if (prototype !== Object.prototype && prototype !== null) return { ok: false }
    const ownKeys = Reflect.ownKeys(input)
    if (ownKeys.some((key) => typeof key !== 'string')) return { ok: false }
    const keys = ownKeys as string[]
    const candidate = input as Record<string, unknown>
    const descriptors = Object.getOwnPropertyDescriptors(candidate)
    if (keys.some((key) => {
      const descriptor = descriptors[key]
      return !descriptor || !descriptor.enumerable || !('value' in descriptor)
    })) return { ok: false }
    const has = (key: string) => Object.prototype.hasOwnProperty.call(descriptors, key)
    if (
      has('continuation')
      || has('runtimeTaskContinuation')
      || has('inboxContinuation')
      || has('orchestratorContinuation')
      || has('finalOutput')
      || has('goalWork')
      || has('interruptedContinuation')
      || has('goalContinuation')
    ) return { ok: false }
    if (has('systemPromptAppend')) return { ok: false }
    if (has('cwd') || has('mcpServerAssets') || has('capabilityEntries')) return { ok: false }
    if (
      has('reasoningConfig')
      || has('externalAgentConfig')
      || has('enableExtendedThinking')
      || has('thinkingBudget')
      || has('modelReasoningCapability')
    ) return { ok: false }
    if (
      has('userTurnAdmission')
      || has('capturedContextFingerprintProjection')
      || has('rendererUserTurnClaim')
    ) return { ok: false }
    if (keys.some((key) => (
      !CHAT_SEND_RENDERER_KEY_SET.has(key) && CHAT_SEND_AUTHORITY_KEY_PATTERN.test(key)
    ))) return { ok: false }
    const valueFor = (key: string): unknown => descriptors[key]?.value
    const projected: Record<string, unknown> = {}
    for (const key of CHAT_SEND_RENDERER_KEYS) {
      if (
        key !== 'userTurn'
        && key !== 'capturedContext'
        && key !== 'backendType'
        && key !== 'apiProvider'
        && key !== 'model'
        && key !== 'thinkingTier'
        && key !== 'speedTier'
        && key !== 'astra'
        && key !== 'mcpRequest'
        && has(key)
      ) {
        projected[key] = valueFor(key)
      }
    }
    if (has('userTurn')) {
      const normalizedTurn = normalizeRendererChatUserTurnDraft(valueFor('userTurn'))
      if (!normalizedTurn.ok) return normalizedTurn.message ? normalizedTurn : { ok: false }
      if (has('userMessageId') || has('rawUserContent')) return { ok: false }
      projected.userMessageId = normalizedTurn.admission.messageId
      projected.rawUserContent = normalizedTurn.admission.displayContent
      projected.userTurnAdmission = normalizedTurn.admission
      projected.rendererUserTurnClaim = 'new'
      if (normalizedTurn.admission.quotes.length > 0) {
        projected.content = projectAdmittedChatUserTurnModelContent(normalizedTurn.admission)
      }
    } else {
      const normalizedExisting = normalizeRendererExistingUserTurnClaim({
        messageId: valueFor('userMessageId'),
        displayContent: valueFor('rawUserContent'),
      })
      if (!normalizedExisting.ok) return normalizedExisting.message ? normalizedExisting : { ok: false }
      projected.userMessageId = normalizedExisting.claim.messageId
      projected.rawUserContent = normalizedExisting.claim.displayContent
      projected.rendererUserTurnClaim = 'existing'
    }
    const normalizedContext = normalizeRendererCapturedConversationContext(valueFor('capturedContext'))
    if (!normalizedContext.ok) {
      console.warn('[Chat] Ignoring unavailable captured conversation context:', normalizedContext.reasonCode)
    } else if (normalizedContext.normalized) {
      projected.capturedContext = normalizedContext.normalized.context
      projected.capturedContextFingerprintProjection = normalizedContext.normalized.fingerprintProjection
    }
    const thinkingTier = valueFor('thinkingTier')
    if (valueFor('mcpRequest') !== undefined) {
      const request = parseComposerMcpTurnRequest(valueFor('mcpRequest'))
      if (!request || projected.rendererUserTurnClaim !== 'new' || typeof projected.rawUserContent !== 'string'
        || !matchesMcpRequestLine(projected.rawUserContent, request)) return { ok: false }
      projected.mcpRequest = request
    }
    if (valueFor('astra') !== undefined) {
      const astra = parseAstraTurnOptions(valueFor('astra'))
      if (!astra) return { ok: false }
      projected.astra = astra
    }
    const speedTier = valueFor('speedTier')
    if (speedTier !== undefined) {
      if (!isModelSpeedTier(speedTier)) return { ok: false }
      projected.speedTier = speedTier
    }
    if (thinkingTier !== undefined && !CHAT_REASONING_TIERS.has(thinkingTier as ReasoningTier)) {
      return { ok: false }
    }
    const backendType = valueFor('backendType')
    const apiProvider = rendererRouteValue(valueFor('apiProvider'))
    // A model is an exact wire identity, including for custom gateways.
    const model = rendererRouteValue(valueFor('model'), null)
    if (backendType !== 'native_agent' || !apiProvider.ok || !model.ok) return { ok: false }
    projected.backendType = 'native_agent'
    if (apiProvider.value) projected.apiProvider = apiProvider.value
    if (model.value) projected.model = model.value
    if (thinkingTier !== undefined) projected.thinkingTier = thinkingTier
    return { ok: true, params: projected as DispatchChatParams }
  } catch {
    return { ok: false }
  }
}

/** Durable queues retain only the existing Renderer intent, never its Main admission capability. */
export function normalizeQueuedChatSendRequest(input: unknown): ChatQueuedMessage['send'] {
  const projected = projectRendererChatSendParams(input)
  if (!projected.ok) throw new Error(projected.message ?? 'chat_turn_control_invalid_send')
  if (!projected.params.userTurnAdmission) throw new Error('chat_turn_control_invalid_send')
  const params = projected.params
  const candidate = input as Record<string, unknown>
  if (candidate.commandAction !== undefined && (candidate.commandAction !== 'compact'
      || !/^\/compact(?:\s|$)/u.test(params.userTurnAdmission!.displayContent))) throw new Error('chat_turn_control_invalid_send')
  if (Object.keys(candidate).some(key => key !== 'commandAction' && !CHAT_SEND_RENDERER_KEY_SET.has(key))
      || candidate.runtimeTaskNotificationClaim !== undefined || candidate.emitResponses === false
      || typeof params.sessionId !== 'string' || !params.sessionId.trim()
      || typeof params.requestId !== 'string' || !params.requestId.trim()
      || params.allowedTools !== undefined && (!Array.isArray(params.allowedTools) || params.allowedTools.some(tool => typeof tool !== 'string'))) {
    throw new Error('chat_turn_control_invalid_send')
  }
  const user = params.userTurnAdmission!
  return {
    ...(candidate.commandAction === 'compact' ? { commandAction: 'compact' } : {}),
    sessionId: params.sessionId, requestId: params.requestId, backendType: 'native_agent',
    content: projectAdmittedChatUserTurnModelContent(user),
    ...(params.thinkingTier === undefined ? {} : { thinkingTier: params.thinkingTier }),
    ...(params.astra ? { astra: params.astra } : {}),
    ...(params.mcpRequest ? { mcpRequest: params.mcpRequest } : {}),
    ...(params.speedTier === undefined ? {} : { speedTier: params.speedTier }),
    userTurn: projectAdmittedUserTurnDraft(user),
    ...(params.apiProvider === undefined ? {} : { apiProvider: params.apiProvider }),
    ...(params.model === undefined ? {} : { model: params.model }),
    ...(params.modelLabel === undefined ? {} : { modelLabel: params.modelLabel }),
    ...(params.providerLabel === undefined ? {} : { providerLabel: params.providerLabel }),
    ...(params.allowedTools === undefined ? {} : { allowedTools: params.allowedTools }),
    ...(params.toolSurfaceContext === undefined ? {} : {
      toolSurfaceContext: createToolSurfaceEntryContext({ planMode: normalizeToolSurfaceEntryContext(params.toolSurfaceContext).planMode === true }),
    }),
    ...(params.capturedContext === undefined ? {} : { capturedContext: params.capturedContext }),
  }
}

export function projectAdmittedUserTurnDraft(user: RendererChatUserTurnAdmission): ChatUserTurnDraft {
  return { version: 1, messageId: user.messageId, displayContent: user.displayContent,
    quotes: user.quotes.map(({ truncated: _truncated, ...quote }) => quote), attachments: user.attachments }
}
