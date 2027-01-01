// SPDX-License-Identifier: MPL-2.0
import { isLocalLiveChannelId, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import type { LiveVoiceSessionUpdate } from './live-session-contracts'
import { liveCheckpointSummary } from './live-task-updates'
import { formatScreenReplySummary, isLiveRecord, LIVE_SCREEN_REPLY_SUMMARY_CHARS } from './live-wire-utils'

export function summarizeScreenReplyCheckpoint(update: LiveVoiceSessionUpdate): string | undefined {
  const { summary } = update
  if (!update.triggerVoiceResponse || update.kind === 'progress' || !summary.trim()) return
  return liveCheckpointSummary(summary, LIVE_SCREEN_REPLY_SUMMARY_CHARS) || formatScreenReplySummary(summary)
}

export function providerDisplayLabel(channelId: string): string {
  if (channelId.startsWith('api_')) return '自定义实时通话'
  if (isLocalLiveChannelId(channelId)) return '本地实时通话'
  if (channelId === 'qwen') return 'Qwen'
  if (channelId === 'xai') return 'xAI'
  if (channelId === GOOGLE_VERTEX_PROVIDER_ID) return 'Google Vertex AI Live'
  if (channelId === 'google') return 'Google Gemini Live'
  return 'OpenAI Realtime'
}

export function liveDurationReceipt(event: Record<string, unknown>): number | undefined {
  const usage = isLiveRecord(event.usage) ? event.usage
    : isLiveRecord(event.session) && isLiveRecord(event.session.usage) ? event.session.usage : undefined
  const seconds = usage?.seconds
  const duration = typeof seconds === 'number' && seconds >= 0 ? Math.round(seconds * 1000) : NaN
  return Number.isSafeInteger(duration) ? duration : undefined
}

export function resamplePcm16MonoBase64(pcmBase64: string, fromRate: number, toRate: number): string {
  if (!pcmBase64 || fromRate <= 0 || toRate <= 0 || fromRate === toRate) return pcmBase64
  const raw = Buffer.from(pcmBase64, 'base64')
  const sampleCount = Math.floor(raw.length / 2)
  if (sampleCount === 0) return pcmBase64
  const ratio = fromRate / toRate
  const outputCount = Math.max(1, Math.round(sampleCount / ratio))
  const out = Buffer.allocUnsafe(outputCount * 2)
  for (let i = 0; i < outputCount; i += 1) {
    const srcPos = i * ratio
    const idx0 = Math.min(sampleCount - 1, Math.floor(srcPos))
    const idx1 = Math.min(sampleCount - 1, idx0 + 1)
    const frac = srcPos - idx0
    const s0 = raw.readInt16LE(idx0 * 2)
    const s1 = raw.readInt16LE(idx1 * 2)
    const interpolated = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)))
    out.writeInt16LE(interpolated, i * 2)
  }
  return out.toString('base64')
}

export function readSafeUsageInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

export function readBoundedUsageString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || trimmed.includes('\0')) return undefined
  return trimmed
}

export async function emitEndedAfterPersistence(emit:(event:LiveVoiceEventDto)=>void, callId:string, writes:Promise<void>[], detail?:string) {
  const endedAt=Date.now()
  await Promise.allSettled(writes)
  emit({type:'status',callId,status:'ended',endedAt,...(detail ? {detail} : {})})
}
