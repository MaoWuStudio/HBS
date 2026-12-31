// SPDX-License-Identifier: MPL-2.0

export const LIVE_SCREEN_REPLY_SILENCE_MS = 420
export const LIVE_VOICE_REPLY_SILENCE_MS = 800
export const LIVE_TRANSCRIPT_PAIR_SETTLE_MS = 300
export const LIVE_SCREEN_REPLY_SUMMARY_CHARS = 140
export const LIVE_EVENT_TEXT_MAX_BYTES = 500

const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u

export function isLiveRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isValidJpegBase64(data: unknown): data is string {
  return typeof data === 'string' && JPEG_BASE64_RE.test(data)
}

export function isValidSdpOffer(sdp: unknown): sdp is string {
  return typeof sdp === 'string' && /^v=0\r?\n/u.test(sdp) && /^m=audio /mu.test(sdp)
}

export function isValidSdpAnswer(sdp: unknown, secret?: string): sdp is string {
  return typeof sdp === 'string' && /^v=0\r?\n/u.test(sdp) && (!secret || !sdp.includes(secret))
}

export function formatScreenReplySummary(text: string): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= LIVE_SCREEN_REPLY_SUMMARY_CHARS) return clean
  return clean.slice(0, LIVE_SCREEN_REPLY_SUMMARY_CHARS - 1) + '…'
}
