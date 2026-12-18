// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { boundedTrimmedString, isWellFormedUtf16, readDenseDataArray, readExactRecord } from './chat-admission-data'

import type { ChatUserTurnDraftAnnotation, ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { readChatReferenceSource, type ChatReferenceSource } from '@shared/chat/chatReferenceSource'
import { readStoredMediaLocation } from '@shared/chat/chatAttachmentSource'

const CHAT_USER_TURN_QUOTE_SOURCE_MESSAGE_ID_MAX_BYTES = 512
const ANNOTATION_KEYS = new Set(['id', 'note'])
const QUOTE_KEYS = new Set([
  'sourceRole',
  'sourceMessageId',
  'media',
  'sourceLabel',
  'source',
  'annotation',
  'scope',
  'text',
])

type Sha256Digest = `sha256:${string}`

export type ChatUserTurnQuoteAdmissionFailureReason =
  | 'chat_user_turn_quote_count_exceeded'
  | 'chat_user_turn_quote_invalid'
  | 'chat_user_turn_quote_too_large'

export type NormalizedChatUserTurnQuote = Readonly<ChatUserTurnDraftQuote & {
  truncated: boolean
}>

export type ChatUserTurnQuoteFingerprintProjection = Readonly<{
  sourceRole: ChatUserTurnDraftQuote['sourceRole']
  sourceMessageId?: string
  media?: ChatUserTurnDraftQuote['media']
  sourceLabel?: string
  source?: ChatReferenceSource
  annotation?: Readonly<{ id?: string; noteByteLength: number; noteSha256: Sha256Digest }>
  scope: ChatUserTurnDraftQuote['scope']
  textByteLength: number
  textSha256: Sha256Digest
  truncated: boolean
}>

export type NormalizedChatUserTurnQuotes = Readonly<{
  quotes: readonly NormalizedChatUserTurnQuote[]
  fingerprintProjections: readonly ChatUserTurnQuoteFingerprintProjection[]
}>

export type ChatUserTurnQuoteNormalizationResult =
  | Readonly<{ ok: true; normalized: NormalizedChatUserTurnQuotes }>
  | Readonly<{ ok: false; reasonCode: ChatUserTurnQuoteAdmissionFailureReason }>

function normalizeAnnotation(value: unknown): ChatUserTurnDraftAnnotation | null {
  const record = readExactRecord(value, ANNOTATION_KEYS)
  if (!record
    || typeof record.note !== 'string' || !isWellFormedUtf16(record.note)
    || record.id !== undefined && (typeof record.id !== 'string' || !record.id.trim() || !isWellFormedUtf16(record.id))) return null
  return Object.freeze({ ...(typeof record.id === 'string' ? { id: record.id } : {}), note: record.note })
}

function normalizeQuote(value: unknown): Readonly<{
  quote: NormalizedChatUserTurnQuote
  projection: ChatUserTurnQuoteFingerprintProjection
}> | null {
  const record = readExactRecord(value, QUOTE_KEYS, ['sourceRole', 'scope', 'text'])
  if (
    !record
    || (record.sourceRole !== 'user'
      && record.sourceRole !== 'assistant'
      && record.sourceRole !== 'system')
    || (record.scope !== 'message' && record.scope !== 'selection')
    || typeof record.text !== 'string'
    || !isWellFormedUtf16(record.text)
  ) return null

  const text = record.text
  if (text.length === 0 && record.annotation === undefined) return null
  const truncated = false

  let sourceMessageId: string | undefined
  if (record.sourceMessageId !== undefined) {
    sourceMessageId = boundedTrimmedString(
      record.sourceMessageId,
      CHAT_USER_TURN_QUOTE_SOURCE_MESSAGE_ID_MAX_BYTES,
    ) ?? undefined
    if (!sourceMessageId || sourceMessageId !== record.sourceMessageId) return null
  }
  let sourceLabel: string | undefined
  if (record.sourceLabel !== undefined) {
    if (typeof record.sourceLabel !== 'string' || !record.sourceLabel.trim() || !isWellFormedUtf16(record.sourceLabel)) return null
    sourceLabel = record.sourceLabel
  }
  const parsedSource = record.source === undefined ? undefined : readChatReferenceSource(record.source)
  if (parsedSource === null) return null
  const source = parsedSource ? Object.freeze(parsedSource) : undefined
  const media = record.media === undefined ? undefined : readStoredMediaLocation(record.media)
  if (media === null || media && (source || !sourceMessageId || record.scope !== 'selection' || record.sourceRole !== 'user')) return null
  const annotation = record.annotation === undefined ? undefined : normalizeAnnotation(record.annotation)
  if (annotation === null) return null
  const quote = Object.freeze({
    sourceRole: record.sourceRole,
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(media ? { media: Object.freeze(media) } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(source ? { source } : {}),
    ...(annotation ? { annotation } : {}),
    scope: record.scope,
    text,
    truncated,
  }) as NormalizedChatUserTurnQuote
  return Object.freeze({
    quote,
    projection: Object.freeze({
      sourceRole: quote.sourceRole,
      ...(quote.sourceMessageId ? { sourceMessageId: quote.sourceMessageId } : {}),
      ...(quote.media ? { media: quote.media } : {}),
      ...(quote.sourceLabel ? { sourceLabel: quote.sourceLabel } : {}),
      ...(quote.source ? { source: quote.source } : {}),
      ...(quote.annotation ? { annotation: Object.freeze({
        ...(quote.annotation.id !== undefined ? { id: quote.annotation.id } : {}),
        noteByteLength: Buffer.byteLength(quote.annotation.note, 'utf8'),
        noteSha256: `sha256:${createHash('sha256').update(quote.annotation.note).digest('hex')}` as Sha256Digest,
      }) } : {}),
      scope: quote.scope,
      textByteLength: Buffer.byteLength(text, 'utf8'),
      textSha256: `sha256:${createHash('sha256').update(text).digest('hex')}`,
      truncated,
    }),
  })
}

export function normalizeRendererChatUserTurnQuotes(
  input: unknown,
): ChatUserTurnQuoteNormalizationResult {
  if (input === undefined) {
    return Object.freeze({
      ok: true as const,
      normalized: Object.freeze({
        quotes: Object.freeze([]),
        fingerprintProjections: Object.freeze([]),
      }),
    })
  }
  const rawQuotes = readDenseDataArray(input)
  if (!rawQuotes) {
    return Object.freeze({
      ok: false as const,
      reasonCode: 'chat_user_turn_quote_invalid' as const,
    })
  }
  const quotes: NormalizedChatUserTurnQuote[] = []
  const projections: ChatUserTurnQuoteFingerprintProjection[] = []
  for (const candidate of rawQuotes) {
    const normalized = normalizeQuote(candidate)
    if (!normalized) {
      return Object.freeze({
        ok: false as const,
        reasonCode: 'chat_user_turn_quote_invalid' as const,
      })
    }
    quotes.push(normalized.quote)
    projections.push(normalized.projection)
  }
  return Object.freeze({
    ok: true as const,
    normalized: Object.freeze({
      quotes: Object.freeze(quotes),
      fingerprintProjections: Object.freeze(projections),
    }),
  })
}
