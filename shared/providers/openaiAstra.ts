// SPDX-License-Identifier: MPL-2.0
import { normalizeCanonicalModelSlug } from './modelIdentity'

export function isAstra63(model?: string | null): boolean {
  return normalizeCanonicalModelSlug(model).replace(/-\d{4}-\d{2}-\d{2}$/u, '').replace(/-fast$/u, '') === 'gpt-6.3-astra'
}

export type VideoInterval = Readonly<{ start: number; end: number }>
type Selection = Readonly<{ index: number; name: string }>
export type AstraMedia = Selection & (
  | { kind: 'audio' }
  | { kind: 'video'; intervals: readonly VideoInterval[] }
  | { kind: 'transcript'; keywords: readonly string[] }
)

export interface AstraTurnOptions {
  readonly persistent?: 'start' | 'renew'
  readonly media?: AstraMedia
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Only the current user turn can select an attachment. Paths and tool-supplied ranges confer no authority. */
export function parseAstraTurnOptions(value: unknown): AstraTurnOptions | undefined {
  if (!record(value)) return
  const { persistent, media } = value
  if (persistent !== undefined && persistent !== 'start' && persistent !== 'renew') return
  if (media === undefined) return persistent ? { persistent } : undefined
  if (!record(media)) return
  const { index, name, kind, intervals, keywords } = media
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || typeof name !== 'string' || !name) return
  if (kind === 'audio') return { ...(persistent ? { persistent } : {}), media: { index, name, kind } }
  if (kind === 'transcript' && Array.isArray(keywords) && keywords.length
    && keywords.every((k): k is string => typeof k === 'string' && Boolean(k.trim()))) {
    return { ...(persistent ? { persistent } : {}), media: { index, name, kind, keywords: keywords.map(k => k.trim()) } }
  }
  if (kind !== 'video' || !Array.isArray(intervals) || !intervals.length) return
  const ranges: VideoInterval[] = []
  for (const range of intervals) {
    if (!record(range)) return
    const { start, end } = range
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start)
      || !Number.isFinite(end) || start < 0 || start >= end) return
    ranges.push({ start, end })
  }
  return { ...(persistent ? { persistent } : {}), media: { index, name, kind, intervals: ranges } }
}
