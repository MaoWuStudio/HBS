// SPDX-License-Identifier: MPL-2.0

export const SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL = 'session:messages:outline' as const

export const REAL_WALL_CLOCK_MIN_MS = 946_684_800_000 // 2000-01-01T00:00:00Z
const CLUSTER_IDLE_GAP_MS = 30 * 60 * 1000
const MAX_TURNS_PER_CAPSULE = 22
const SHORT_SESSION_DOT_LIMIT = 14
const CAPSULE_RAIL_PADDING = 7
const DOT_HIT_HEIGHT = 11

export interface SessionNavigationOutlineRequest {
  readonly sessionId: string
}

export interface SessionNavigationTurnOutline {
  readonly id: string
  readonly replyMessageId?: string
  readonly timestamp: number
  readonly endTimestamp: number
  readonly promptExcerpt: string
  readonly replyExcerpt: string
  readonly compactionBoundaryAfter?: boolean
  readonly compactionHeadline?: string
  readonly kind?: 'turn' | 'voice'
  /** Internal live-window marker when a paginated slice starts mid-turn with an assistant reply. */
  readonly orphanReply?: boolean
}

export interface SessionNavigationOutline {
  readonly sessionId: string
  readonly historyRevision: number
  readonly turns: readonly SessionNavigationTurnOutline[]
}

export type CapsuleNavigationItem =
  | {
      readonly kind: 'dot'
      readonly id: string
      readonly turnIndex: number
      readonly turn: SessionNavigationTurnOutline
      readonly current: boolean
      readonly centerY: number
      readonly hitHeight: number
      readonly dotSize: number
    }
  | {
      readonly kind: 'capsule'
      readonly id: string
      readonly startTurnIndex: number
      readonly endTurnIndex: number
      readonly turns: readonly SessionNavigationTurnOutline[]
      readonly current: boolean
      readonly activeTurnIndexInCluster: number | null
      readonly title: string
      readonly centerY: number
      readonly hitHeight: number
      readonly pillHeight: number
    }

export interface CapsuleNavigationLayout {
  readonly height: number
  readonly items: readonly CapsuleNavigationItem[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function parseSessionNavigationOutlineRequest(
  raw: unknown,
): SessionNavigationOutlineRequest | null {
  if (!isPlainRecord(raw) || typeof raw.sessionId !== 'string') return null
  const sessionId = raw.sessionId.trim()
  return sessionId ? { sessionId } : null
}

export function parseSessionNavigationOutlineResponse(
  raw: unknown,
): SessionNavigationOutline | null {
  if (
    !isPlainRecord(raw)
    || typeof raw.sessionId !== 'string'
    || typeof raw.historyRevision !== 'number'
    || !Number.isFinite(raw.historyRevision)
    || !Array.isArray(raw.turns)
  ) {
    return null
  }
  const turns: SessionNavigationTurnOutline[] = []
  for (const entry of raw.turns) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || !entry.id.trim()) continue
    const timestamp = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : 0
    const endTimestamp = typeof entry.endTimestamp === 'number' && Number.isFinite(entry.endTimestamp)
      ? Math.max(timestamp, entry.endTimestamp)
      : timestamp
    turns.push({
      id: entry.id,
      ...(typeof entry.replyMessageId === 'string' && entry.replyMessageId.trim()
        ? { replyMessageId: entry.replyMessageId }
        : {}),
      timestamp,
      endTimestamp,
      promptExcerpt: typeof entry.promptExcerpt === 'string' ? entry.promptExcerpt : '',
      replyExcerpt: typeof entry.replyExcerpt === 'string' ? entry.replyExcerpt : '',
      ...(entry.compactionBoundaryAfter === true ? { compactionBoundaryAfter: true } : {}),
      ...(typeof entry.compactionHeadline === 'string' && entry.compactionHeadline.trim()
        ? { compactionHeadline: entry.compactionHeadline }
        : {}),
      ...(entry.kind === 'voice' ? { kind: 'voice' } : {}),
    })
  }
  return {
    sessionId: raw.sessionId,
    historyRevision: raw.historyRevision,
    turns,
  }
}

function truncateCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

export function summarizePromptText(raw: string, fallback = ''): string {
  const cleaned = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return fallback
  return truncateCleanly(cleaned, 160)
}

export function summarizeReplyText(raw: string): string {
  if (!raw.trim()) return ''
  const lines: string[] = []
  let insideFence = false
  for (const rawLine of raw.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      insideFence = !insideFence
      continue
    }
    if (insideFence || !trimmed) continue
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue
    const stripped = trimmed
      .replace(/^(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .trim()
    if (!stripped) continue
    lines.push(stripped)
    if (lines.length >= 3) break
  }
  if (!lines.length) return ''
  return truncateCleanly(lines.join(' ').replace(/\s+/g, ' '), 220)
}

const GENERIC_COMPACTION_HEADERS = new Set([
  'summary',
  'context summary',
  'conversation summary',
  'goal',
  'current goal',
  'task',
  'overview',
  'status',
  'progress',
  '摘要',
  '内容摘要',
  '阶段摘要',
  '上下文摘要',
  '会话摘要',
  '压缩摘要',
  '目标',
  '当前目标',
  '当前进展',
  '当前状态',
  '已完成',
  '背景',
  '概述',
])

export function extractCompactionHeadline(rawSummary: string): string | undefined {
  if (!rawSummary.trim()) return undefined
  for (const rawLine of rawSummary.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^\[.*compaction summary.*\]$/i.test(trimmed)) continue
    if (/^<\/?[a-zA-Z0-9_-]+>$/.test(trimmed)) continue
    const stripped = trimmed
      .replace(/^(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/^[【[]?([^】\]]+)[】\]]?[：:]\s*/, '$1：')
      .trim()
    if (!stripped) continue
    if (GENERIC_COMPACTION_HEADERS.has(stripped.toLowerCase().replace(/[：:]$/, ''))) continue
    return truncateCleanly(stripped, 72)
  }
  return undefined
}

/**
 * Merges full-session persisted turn outlines with the live rendered message window
 * without duplicating split boundary turns when a 64-message page starts mid-turn.
 */
export function mergeSessionNavigationTurns(input: {
  readonly persistedTurns: readonly SessionNavigationTurnOutline[]
  readonly liveTurns: readonly SessionNavigationTurnOutline[]
  readonly hasMoreHistory: boolean
}): readonly SessionNavigationTurnOutline[] {
  const { persistedTurns, liveTurns, hasMoreHistory } = input
  const persistedById = new Map<string, SessionNavigationTurnOutline>()
  for (const turn of persistedTurns) persistedById.set(turn.id, turn)

  const enrichTurn = (live: SessionNavigationTurnOutline): SessionNavigationTurnOutline => {
    const persisted = persistedById.get(live.id)
    if (!persisted) {
      if (!live.orphanReply) return live
      const { orphanReply: _unused, ...clean } = live
      return clean
    }
    const { orphanReply: _unused, ...clean } = live
    return {
      ...clean,
      replyMessageId: clean.replyMessageId ?? persisted.replyMessageId,
      replyExcerpt: clean.replyExcerpt || persisted.replyExcerpt,
      endTimestamp: Math.max(clean.endTimestamp, persisted.endTimestamp),
      ...(clean.compactionBoundaryAfter || persisted.compactionBoundaryAfter
        ? { compactionBoundaryAfter: true }
        : {}),
      ...(clean.compactionHeadline ?? persisted.compactionHeadline
        ? { compactionHeadline: clean.compactionHeadline ?? persisted.compactionHeadline }
        : {}),
    }
  }

  if (!hasMoreHistory) {
    return liveTurns.map(enrichTurn)
  }
  if (persistedTurns.length === 0) {
    return liveTurns.map(enrichTurn)
  }
  if (liveTurns.length === 0) {
    return persistedTurns
  }

  const leadingOrphan = liveTurns[0]?.orphanReply ? liveTurns[0] : undefined
  const nonOrphanStart = leadingOrphan ? 1 : 0
  const persistedIndexById = new Map(persistedTurns.map((turn, index) => [turn.id, index]))

  for (let liveIdx = nonOrphanStart; liveIdx < liveTurns.length; liveIdx += 1) {
    const matchIndex = persistedIndexById.get(liveTurns[liveIdx]!.id)
    if (matchIndex !== undefined) {
      const prefix = persistedTurns.slice(0, matchIndex)
      if (leadingOrphan && prefix.length > 0) {
        const lastPrefix = prefix[prefix.length - 1]!
        prefix[prefix.length - 1] = {
          ...lastPrefix,
          replyMessageId: leadingOrphan.replyMessageId ?? leadingOrphan.id ?? lastPrefix.replyMessageId,
          replyExcerpt: leadingOrphan.replyExcerpt || lastPrefix.replyExcerpt,
          endTimestamp: Math.max(lastPrefix.endTimestamp, leadingOrphan.endTimestamp),
        }
      }
      return [...prefix, ...liveTurns.slice(liveIdx).map(enrichTurn)]
    }
  }

  // Fallback when the loaded page contains only a giant multi-step reply of the last
  // persisted turn plus any brand-new optimistic turns not yet committed to SQLite.
  const merged = [...persistedTurns]
  if (leadingOrphan && merged.length > 0) {
    const tail = merged[merged.length - 1]!
    merged[merged.length - 1] = {
      ...tail,
      replyMessageId: leadingOrphan.replyMessageId ?? leadingOrphan.id ?? tail.replyMessageId,
      replyExcerpt: leadingOrphan.replyExcerpt || tail.replyExcerpt,
      endTimestamp: Math.max(tail.endTimestamp, leadingOrphan.endTimestamp),
    }
  }
  for (let liveIdx = nonOrphanStart; liveIdx < liveTurns.length; liveIdx += 1) {
    const candidate = liveTurns[liveIdx]!
    if (!persistedIndexById.has(candidate.id)) {
      merged.push(enrichTurn(candidate))
    }
  }
  return merged
}

function isRealTimestamp(timestamp: number): boolean {
  return Number.isFinite(timestamp) && timestamp >= REAL_WALL_CLOCK_MIN_MS
}

function localDayKey(timestamp: number): string | null {
  if (!isRealTimestamp(timestamp)) return null
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

function isSlashCommandOnly(promptExcerpt: string): boolean {
  return /^\/[a-zA-Z0-9_-]+$/.test(promptExcerpt.trim())
}

function resolveClusterTitle(
  turns: readonly SessionNavigationTurnOutline[],
  fallbackTitle: string,
): string {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const headline = turns[index]!.compactionHeadline?.trim()
    if (headline) return headline
  }
  const meaningful = turns.find(turn => turn.promptExcerpt.trim() && !isSlashCommandOnly(turn.promptExcerpt))
    ?? turns.find(turn => turn.promptExcerpt.trim())
  return meaningful ? truncateCleanly(meaningful.promptExcerpt.trim(), 64) : fallbackTitle
}

interface RawSpanCluster {
  start: number
  end: number
}

function splitUnpinnedSpanIntoClusters(
  turns: readonly SessionNavigationTurnOutline[],
  spanStart: number,
  spanEnd: number,
): RawSpanCluster[] {
  const raw: RawSpanCluster[] = []
  let currentStart = spanStart
  for (let index = spanStart; index < spanEnd; index += 1) {
    const prev = turns[index]!
    const next = turns[index + 1]!
    const count = index - currentStart + 1
    const prevDay = localDayKey(prev.endTimestamp)
    const nextDay = localDayKey(next.timestamp)
    const dayChanged = prevDay !== null && nextDay !== null && prevDay !== nextDay
    const idleGap = isRealTimestamp(prev.endTimestamp) && isRealTimestamp(next.timestamp)
      ? next.timestamp - prev.endTimestamp >= CLUSTER_IDLE_GAP_MS
      : false
    if (
      prev.compactionBoundaryAfter === true
      || dayChanged
      || idleGap
      || count >= MAX_TURNS_PER_CAPSULE
    ) {
      raw.push({ start: currentStart, end: index })
      currentStart = index + 1
    }
  }
  raw.push({ start: currentStart, end: spanEnd })

  // Coalesce 1-turn fragments into an adjacent sub-cluster within the same span unless
  // separated by an explicit compaction boundary.
  if (raw.length <= 1) return raw
  const coalesced: RawSpanCluster[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const cluster = raw[i]!
    const size = cluster.end - cluster.start + 1
    if (size === 1) {
      const prev = coalesced.at(-1)
      const prevHasHardBoundary = prev ? turns[prev.end]?.compactionBoundaryAfter === true : true
      if (prev && !prevHasHardBoundary) {
        prev.end = cluster.end
        continue
      }
      const next = raw[i + 1]
      const selfHasHardBoundary = turns[cluster.end]?.compactionBoundaryAfter === true
      if (next && !selfHasHardBoundary) {
        raw[i + 1] = { start: cluster.start, end: next.end }
        continue
      }
    }
    coalesced.push({ ...cluster })
  }
  return coalesced
}

function capsulePillHeight(turnCount: number, scale = 1): number {
  const raw = Math.round(Math.min(30, 11 + Math.log2(Math.max(2, turnCount)) * 4.2) * scale)
  return Math.max(10, raw)
}

type DraftSegment =
  | { kind: 'dot'; index: number }
  | { kind: 'capsule'; start: number; end: number }

function buildDraftSegments(
  turns: readonly SessionNavigationTurnOutline[],
  activeIndex: number,
  neighborRadius: number,
  tailDots: number,
  keepHeadDot: boolean,
): DraftSegment[] {
  const total = turns.length
  const pinned = new Set<number>()
  if (keepHeadDot && total > 0) pinned.add(0)
  for (let offset = -neighborRadius; offset <= neighborRadius; offset += 1) {
    const candidate = activeIndex + offset
    if (candidate >= 0 && candidate < total) pinned.add(candidate)
  }
  for (let i = Math.max(0, total - tailDots); i < total; i += 1) {
    pinned.add(i)
  }

  const segments: DraftSegment[] = []
  let index = 0
  while (index < total) {
    if (pinned.has(index)) {
      segments.push({ kind: 'dot', index })
      index += 1
      continue
    }
    let spanEnd = index
    while (spanEnd + 1 < total && !pinned.has(spanEnd + 1)) {
      spanEnd += 1
    }
    const spanLength = spanEnd - index + 1
    if (spanLength <= 2) {
      for (let k = index; k <= spanEnd; k += 1) segments.push({ kind: 'dot', index: k })
    } else {
      for (const cluster of splitUnpinnedSpanIntoClusters(turns, index, spanEnd)) {
        if (cluster.start === cluster.end) {
          segments.push({ kind: 'dot', index: cluster.start })
        } else {
          segments.push({ kind: 'capsule', start: cluster.start, end: cluster.end })
        }
      }
    }
    index = spanEnd + 1
  }
  return segments
}

function measureSegmentsHeight(segments: readonly DraftSegment[], scale = 1): number {
  const dotH = Math.max(10, Math.round(DOT_HIT_HEIGHT * scale))
  let sum = CAPSULE_RAIL_PADDING * 2
  for (const seg of segments) {
    if (seg.kind === 'dot') sum += dotH
    else sum += capsulePillHeight(seg.end - seg.start + 1, scale) + Math.max(4, Math.round(6 * scale))
  }
  return sum
}

function mergeAdjacentCapsulesToFit(
  turns: readonly SessionNavigationTurnOutline[],
  initial: DraftSegment[],
  budget: number,
): DraftSegment[] {
  const segments = [...initial]
  while (measureSegmentsHeight(segments) > budget) {
    let bestPairIndex = -1
    let bestGap = Infinity
    for (let i = 0; i < segments.length - 1; i += 1) {
      const left = segments[i]!
      const right = segments[i + 1]!
      if (left.kind !== 'capsule' || right.kind !== 'capsule') continue
      const leftEnd = turns[left.end]!
      const rightStart = turns[right.start]!
      const gap = isRealTimestamp(leftEnd.endTimestamp) && isRealTimestamp(rightStart.timestamp)
        ? Math.max(0, rightStart.timestamp - leftEnd.endTimestamp)
        : (right.end - left.start)
      const boundaryPenalty = leftEnd.compactionBoundaryAfter ? 86_400_000 : 0
      const score = gap + boundaryPenalty
      if (score < bestGap) {
        bestGap = score
        bestPairIndex = i
      }
    }
    if (bestPairIndex < 0) break
    const left = segments[bestPairIndex] as Extract<DraftSegment, { kind: 'capsule' }>
    const right = segments[bestPairIndex + 1] as Extract<DraftSegment, { kind: 'capsule' }>
    segments.splice(bestPairIndex, 2, { kind: 'capsule', start: left.start, end: right.end })
  }
  return segments
}

/**
 * Builds the one-screen adaptive dot + vertical capsule layout.
 * Short sessions render individual dots; longer sessions keep the head, active
 * viewport neighborhood, and recent tail as dots while compressing intermediate
 * spans by compaction boundaries, idle gaps, and height budget.
 */
export function buildCapsuleNavigationItems(input: {
  readonly turns: readonly SessionNavigationTurnOutline[]
  readonly activeIndex: number
  readonly maxRailHeight: number
  readonly fallbackClusterTitle?: string
}): CapsuleNavigationLayout {
  const { turns, fallbackClusterTitle = '对话片段' } = input
  if (turns.length === 0) return { height: 0, items: [] }
  const clampedActive = Math.max(0, Math.min(turns.length - 1, input.activeIndex))
  const budget = Math.max(72, Math.floor(input.maxRailHeight))

  let segments: DraftSegment[]
  if (
    turns.length <= SHORT_SESSION_DOT_LIMIT
    && turns.length * DOT_HIT_HEIGHT + CAPSULE_RAIL_PADDING * 2 <= budget
  ) {
    segments = turns.map((_, index) => ({ kind: 'dot', index }))
  } else {
    const presets: readonly [number, number, boolean][] = [
      [budget >= 280 ? 2 : 1, 3, true],
      [1, 2, true],
      [0, 1, true],
      [0, 0, false],
    ]
    segments = []
    for (const [radius, tailDots, keepHead] of presets) {
      const candidate = mergeAdjacentCapsulesToFit(
        turns,
        buildDraftSegments(turns, clampedActive, radius, tailDots, keepHead),
        budget,
      )
      segments = candidate
      if (measureSegmentsHeight(candidate) <= budget) break
    }
  }

  const naturalHeight = measureSegmentsHeight(segments, 1)
  const scale = naturalHeight > budget
    ? Math.max(0.55, (budget - CAPSULE_RAIL_PADDING * 2) / Math.max(1, naturalHeight - CAPSULE_RAIL_PADDING * 2))
    : 1
  const dotHitH = Math.max(9, Math.round(DOT_HIT_HEIGHT * scale))

  const items: CapsuleNavigationItem[] = []
  let cursorY = CAPSULE_RAIL_PADDING
  for (const seg of segments) {
    if (seg.kind === 'dot') {
      const turn = turns[seg.index]!
      const current = seg.index === clampedActive
      items.push({
        kind: 'dot',
        id: turn.id,
        turnIndex: seg.index,
        turn,
        current,
        centerY: cursorY + dotHitH / 2,
        hitHeight: dotHitH,
        dotSize: current ? 5.5 : 4.5,
      })
      cursorY += dotHitH
    } else {
      const clusterTurns = turns.slice(seg.start, seg.end + 1)
      const pillHeight = capsulePillHeight(clusterTurns.length, scale)
      const hitHeight = pillHeight + Math.max(4, Math.round(6 * scale))
      const containsCurrent = clampedActive >= seg.start && clampedActive <= seg.end
      items.push({
        kind: 'capsule',
        id: `capsule:${clusterTurns[0]!.id}:${clusterTurns[clusterTurns.length - 1]!.id}`,
        startTurnIndex: seg.start,
        endTurnIndex: seg.end,
        turns: clusterTurns,
        current: containsCurrent,
        activeTurnIndexInCluster: containsCurrent ? clampedActive - seg.start : null,
        title: resolveClusterTitle(clusterTurns, fallbackClusterTitle),
        centerY: cursorY + hitHeight / 2,
        hitHeight,
        pillHeight,
      })
      cursorY += hitHeight
    }
  }

  return {
    height: Math.min(budget, Math.round(cursorY + CAPSULE_RAIL_PADDING)),
    items,
  }
}

export function formatNavigationClockTime(timestamp: number, nowMs = Date.now()): string {
  if (!isRealTimestamp(timestamp)) return ''
  const date = new Date(timestamp)
  const now = new Date(nowMs)
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  const clock = date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  if (sameDay) return clock
  const monthDay = date.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })
  return `${monthDay} ${clock}`
}

export function formatNavigationShortClock(timestamp: number): string {
  if (!isRealTimestamp(timestamp)) return ''
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function formatCapsuleTimeRangeLabel(
  turns: readonly SessionNavigationTurnOutline[],
): string | null {
  if (turns.length === 0) return null
  const first = turns[0]!
  const last = turns[turns.length - 1]!
  if (!isRealTimestamp(first.timestamp) || !isRealTimestamp(last.endTimestamp)) {
    return null
  }
  const startDate = new Date(first.timestamp)
  const endDate = new Date(Math.max(first.timestamp, last.endTimestamp))
  const startClock = formatNavigationShortClock(first.timestamp)
  const endClock = formatNavigationShortClock(Math.max(first.timestamp, last.endTimestamp))
  const sameDay = localDayKey(first.timestamp) === localDayKey(last.endTimestamp)
  const startDayLabel = startDate.toLocaleDateString(undefined, {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  })
  if (sameDay) {
    return startClock === endClock
      ? `${startDayLabel} · ${startClock}`
      : `${startDayLabel} · ${startClock} – ${endClock}`
  }
  const endDayLabel = endDate.toLocaleDateString(undefined, {
    month: 'numeric',
    day: 'numeric',
  })
  return `${startDayLabel} ${startClock} – ${endDayLabel} ${endClock}`
}
