// SPDX-License-Identifier: MPL-2.0
import {
  summarizeLiveVoiceTurnResponsesUsage, type LiveVoiceModalityTokens, type LiveVoiceResponseUsageMetadata,
} from '@shared/contracts/voiceRouting'
import { liveDurationReceipt, readBoundedUsageString, readSafeUsageInt } from './live-session-utils'
import type { createLiveUsageRecorder } from './live-usage'
import { isLiveRecord } from './live-wire-utils'

function readOpenAiModalityTokens(raw: unknown): LiveVoiceModalityTokens | undefined {
  if (!isLiveRecord(raw)) return undefined
  const text = readSafeUsageInt(raw.text_tokens ?? raw.textTokens)
  const audio = readSafeUsageInt(raw.audio_tokens ?? raw.audioTokens)
  const image = readSafeUsageInt(raw.image_tokens ?? raw.imageTokens)
  const video = readSafeUsageInt(raw.video_tokens ?? raw.videoTokens)
  if (text === undefined && audio === undefined && image === undefined && video === undefined) {
    return undefined
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(audio !== undefined ? { audio } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(video !== undefined ? { video } : {}),
  }
}

function parseOpenAiRealtimeResponseDoneUsage(event: Record<string, unknown>, activeId?: string) {
  const resp = isLiveRecord(event.response) ? event.response : undefined
  const session = isLiveRecord(event.session) ? event.session : undefined
  const responseId = readBoundedUsageString(resp?.id, 256) ?? readBoundedUsageString(event.response_id, 256)
    ?? readBoundedUsageString(activeId, 256)
  const itemId = readBoundedUsageString(event.item_id, 256)
  const eventId = readBoundedUsageString(event.event_id, 256)
  const status = readBoundedUsageString(resp?.status, 64)
  for (const raw of [resp?.usage, session?.usage, event.usage]) {
    if (!isLiveRecord(raw)) continue
    const counts = openAiUsageCounts(raw)
    if (!counts) continue
    return { responseId, itemId, eventId, status, counts }
  }
}

export function openAiUsageCounts(rawUsage: Record<string, unknown>) {
  const inputTokens = readSafeUsageInt(rawUsage.input_tokens ?? rawUsage.inputTokens)
  const outputTokens = readSafeUsageInt(rawUsage.output_tokens ?? rawUsage.outputTokens)
  const totalTokens = readSafeUsageInt(rawUsage.total_tokens ?? rawUsage.totalTokens)
  const inDetails = [rawUsage.input_token_details, rawUsage.input_tokens_details, rawUsage.inputTokenDetails].find(isLiveRecord)
  const cachedInputTokens = readSafeUsageInt(inDetails?.cached_tokens ?? inDetails?.cachedTokens
    ?? rawUsage.cached_input_tokens ?? rawUsage.cachedInputTokens)
  const inputModalities = readOpenAiModalityTokens(inDetails)
  const cachedDetails = isLiveRecord(inDetails?.cached_tokens_details)
    ? inDetails.cached_tokens_details
    : isLiveRecord(inDetails?.cachedTokensDetails)
      ? inDetails.cachedTokensDetails
      : undefined
  const cachedInputModalities = readOpenAiModalityTokens(cachedDetails)
  const outDetails = [rawUsage.output_token_details, rawUsage.output_tokens_details, rawUsage.outputTokenDetails].find(isLiveRecord)
  const outputModalities = readOpenAiModalityTokens(outDetails)
  const reasoningTokens = readSafeUsageInt(outDetails?.reasoning_tokens ?? outDetails?.reasoningTokens ?? rawUsage.reasoning_tokens ?? rawUsage.reasoningTokens)

  if (
    inputTokens === undefined
    && outputTokens === undefined
    && totalTokens === undefined
    && cachedInputTokens === undefined
    && reasoningTokens === undefined
    && !inputModalities
    && !cachedInputModalities
    && !outputModalities
  ) {
    return undefined
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(cachedInputModalities ? { cachedInputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
  }
}

interface ReceiptIdentity {
  sequence: number
  responseId: string | undefined
}

interface ResponseContext {
  model: string
  connectionSequence: number
  rtc: boolean
  activeResponseId?: string
  hasTranscript: boolean
}

/** One ledger per call. Connection-local aliases reset on handoff; sequence
 * numbers and the latest version of each billed response survive until save. */
export class RealtimeVoiceUsage {
  private nextSequence = 1
  private durationMs?: number
  private finalized = false
  private readonly aliases = new Map<string, ReceiptIdentity>()
  private readonly receipts = new Map<number, LiveVoiceResponseUsageMetadata>()
  private anonymous?: ReceiptIdentity

  constructor(private readonly recordUsage: ReturnType<typeof createLiveUsageRecorder>) {}

  get durationFinal() { return this.finalized }

  beginConnection() {
    this.durationMs = undefined
    this.finalized = false
    this.aliases.clear()
    this.resetAnonymous()
  }

  resetAnonymous() { this.anonymous = undefined }

  summarize(responses: readonly LiveVoiceResponseUsageMetadata[]) {
    return summarizeLiveVoiceTurnResponsesUsage(
      responses.map(usage => this.receipts.get(usage.responseSequence) ?? usage),
    )
  }

  // Only a new receipt needs a place in the transcript. Later corrections
  // update its existing slot and will be included when that turn is saved.
  record(event: Record<string, unknown>, context: ResponseContext) {
    const { rtc, model, connectionSequence, activeResponseId, hasTranscript } = context
    // Slot zero is reserved for duration snapshots of the current connection.
    if (rtc && !this.finalized && typeof event.type === 'string' && event.type.startsWith('session.')) {
      const durationMs = liveDurationReceipt(event)
      const finalDuration = event.type === 'session.closed'
      if (durationMs !== undefined && (finalDuration || this.durationMs === undefined || durationMs > this.durationMs)) {
        this.durationMs = durationMs
        this.finalized = finalDuration
        this.recordUsage?.(model, { connectionSequence, responseSequence: 0, durationMs, finalDuration })
      }
    }

    const receipt = parseOpenAiRealtimeResponseDoneUsage(event, rtc ? undefined : activeResponseId)
    if (!receipt) return
    const { responseId, itemId, eventId, status, counts } = receipt
    // An item may be reused across responses. Never join two distinct response IDs.
    const keys = [responseId && 'response:' + responseId, itemId && 'item:' + itemId, eventId && 'event:' + eventId]
      .filter((key): key is string => Boolean(key))
    const anonymous = rtc && !keys.length && hasTranscript
    const prior = anonymous ? this.anonymous : keys.map(key => this.aliases.get(key))
      .find(value => value && (!responseId || !value.responseId || value.responseId === responseId))
    const identity = prior ?? { sequence: this.nextSequence++, responseId }
    identity.responseId ??= responseId
    if (anonymous) this.anonymous = identity
    for (const key of keys) this.aliases.set(key, identity)

    const previous = this.receipts.get(identity.sequence)
    const snapshot: LiveVoiceResponseUsageMetadata = {
      ...previous, ...counts, responseSequence: identity.sequence, connectionSequence,
      responseId: identity.responseId ?? previous?.responseId ?? itemId ?? eventId, status: status ?? previous?.status,
    }
    if (previous && JSON.stringify(previous) === JSON.stringify(snapshot)) return
    this.receipts.set(identity.sequence, snapshot)
    this.recordUsage?.(model, snapshot)
    if (!previous) return { responseId, snapshot }
  }
}
