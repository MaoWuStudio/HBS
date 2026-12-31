// SPDX-License-Identifier: MPL-2.0
import {
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  readLiveVoiceCallTurnMetadata,
} from '../contracts/voiceRouting'
import type { ChatMessage } from './workbenchMessageProtocol'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasNonEmptyJsonArray(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '[]') return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return Array.isArray(parsed) && parsed.length > 0
  } catch {
    return false
  }
}

export function readCoalescedVoiceCallIdFromMetadataRecord(
  meta: unknown,
  hasToolsOrAttachments = false,
): string | null {
  if (hasToolsOrAttachments || !isRecord(meta)) return null
  const direct = readLiveVoiceCallTurnMetadata(meta[LIVE_VOICE_CALL_TURN_METADATA_KEY])
  if (direct) return direct.callId
  const coreEnvelope = meta.harnessCoreMessageV1
  if (isRecord(coreEnvelope) && isRecord(coreEnvelope.metadata)) {
    const nested = readLiveVoiceCallTurnMetadata(coreEnvelope.metadata[LIVE_VOICE_CALL_TURN_METADATA_KEY])
    if (nested) return nested.callId
  }
  return null
}

export function readChatMessageCoalescedVoiceCallId(
  message: Pick<ChatMessage, 'meta' | 'toolCalls' | 'attachments'>,
): string | null {
  const hasToolsOrAttachments = (message.toolCalls?.length ?? 0) > 0 || (message.attachments?.length ?? 0) > 0
  return readCoalescedVoiceCallIdFromMetadataRecord(message.meta, hasToolsOrAttachments)
}

export function readSerializedDbMessageCoalescedVoiceCallId(row: {
  readonly metadata?: string | null
  readonly toolCalls?: string | null
  readonly attachments?: string | null
}): string | null {
  if (typeof row.metadata !== 'string' || !row.metadata.includes(LIVE_VOICE_CALL_TURN_METADATA_KEY)) {
    return null
  }
  if (hasNonEmptyJsonArray(row.toolCalls) || hasNonEmptyJsonArray(row.attachments)) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(row.metadata)
    return readCoalescedVoiceCallIdFromMetadataRecord(parsed)
  } catch {
    return null
  }
}

/**
 * Counts display-level transcript units where a contiguous run of casual voice
 * call turns sharing the same callId counts as a single coalesced unit.
 */
export function countTranscriptVisualUnits<T>(
  items: readonly T[],
  getCallId: (item: T) => string | null,
): number {
  let units = 0
  let previousCallId: string | null = null
  for (const item of items) {
    const callId = getCallId(item)
    if (callId === null || callId !== previousCallId) {
      units += 1
      previousCallId = callId
    }
  }
  return units
}

/**
 * Slices a transcript window by visual units from either edge without splitting
 * a contiguous same-callId live voice call run across the slice boundary.
 */
export function sliceTranscriptByVisualUnits<T>(
  items: readonly T[],
  maxUnits: number,
  keep: 'head' | 'tail',
  getCallId: (item: T) => string | null,
): { items: T[]; evicted: boolean } {
  if (items.length === 0) return { items: [], evicted: false }
  if (maxUnits <= 0) return { items: [], evicted: true }

  if (keep === 'tail') {
    let units = 0
    let activeCallId: string | null = null
    let startIndex = items.length
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const callId = getCallId(items[index]!)
      const continuesUnit = callId !== null && callId === activeCallId
      if (!continuesUnit) {
        if (units >= maxUnits) break
        units += 1
        activeCallId = callId
      }
      startIndex = index
    }
    return { items: items.slice(startIndex), evicted: startIndex > 0 }
  }

  let units = 0
  let activeCallId: string | null = null
  let endIndex = 0
  for (let index = 0; index < items.length; index += 1) {
    const callId = getCallId(items[index]!)
    const continuesUnit = callId !== null && callId === activeCallId
    if (!continuesUnit) {
      if (units >= maxUnits) break
      units += 1
      activeCallId = callId
    }
    endIndex = index + 1
  }
  return { items: items.slice(0, endIndex), evicted: endIndex < items.length }
}

export interface AtomicTurnGroup {
  readonly start: number
  readonly end: number
  readonly visualUnits: number
}

/**
 * Extends a `[startIndex, endIndex)` slice so it never cuts across either a
 * coalesced live voice call run or a multi-step `[user, ...assistant]` turn.
 */
export function extendSliceToTurnBoundaries<T>(
  items: readonly T[],
  startIndex: number,
  endIndex: number,
  accessors: Readonly<{
    getRole: (item: T) => string | undefined
    getCallId: (item: T) => string | null
  }>,
): { startIndex: number; endIndex: number } {
  if (items.length === 0) return { startIndex: 0, endIndex: 0 }
  let start = Math.max(0, Math.min(startIndex, items.length))
  let end = Math.max(start, Math.min(endIndex, items.length))
  if (start === end) return { startIndex: start, endIndex: end }

  while (start > 0) {
    const head = items[start]!
    const prev = items[start - 1]!
    const headCallId = accessors.getCallId(head)
    const prevCallId = accessors.getCallId(prev)
    if (headCallId !== null && prevCallId === headCallId) {
      start -= 1
      continue
    }
    if (accessors.getRole(head) !== 'user') {
      start -= 1
      continue
    }
    break
  }

  while (end < items.length) {
    const next = items[end]!
    const tail = items[end - 1]!
    const tailCallId = accessors.getCallId(tail)
    const nextCallId = accessors.getCallId(next)
    if (tailCallId !== null && nextCallId === tailCallId) {
      end += 1
      continue
    }
    if (accessors.getRole(next) !== 'user') {
      end += 1
      continue
    }
    break
  }

  return { startIndex: start, endIndex: end }
}

/**
 * Partitions a transcript into indivisible turn groups: contiguous same-callId
 * live voice call runs stay together as 1 group (1 visual unit), and each user
 * turn stays attached to all following non-user rows until the next user row.
 */
export function groupTranscriptIntoAtomicTurns<T>(
  items: readonly T[],
  accessors: Readonly<{
    getRole: (item: T) => string | undefined
    getCallId: (item: T) => string | null
  }>,
): AtomicTurnGroup[] {
  const groups: AtomicTurnGroup[] = []
  let index = 0
  while (index < items.length) {
    const start = index
    const firstCallId = accessors.getCallId(items[index]!)
    if (firstCallId !== null) {
      index += 1
      while (index < items.length && accessors.getCallId(items[index]!) === firstCallId) {
        index += 1
      }
      groups.push({ start, end: index, visualUnits: 1 })
      continue
    }
    index += 1
    while (index < items.length) {
      const next = items[index]!
      if (accessors.getCallId(next) !== null) break
      if (accessors.getRole(next) === 'user') break
      index += 1
    }
    groups.push({ start, end: index, visualUnits: index - start })
  }
  return groups
}

/**
 * Slices a transcript window along indivisible turn boundaries while retaining
 * at least `minTurns` complete turns, at least `maxUnits` visual units when
 * available, and the turn containing `anchorId` (plus adjacent turns).
 */
export function sliceTranscriptByTurnAtomicWindow<T>(
  items: readonly T[],
  options: Readonly<{
    maxUnits: number
    minTurns: number
    keep: 'head' | 'tail'
    anchorId?: string | null
  }>,
  accessors: Readonly<{
    getId: (item: T) => string
    getRole: (item: T) => string | undefined
    getCallId: (item: T) => string | null
  }>,
): { items: T[]; evicted: boolean; evictedHead: boolean; evictedTail: boolean } {
  if (items.length === 0) return { items: [], evicted: false, evictedHead: false, evictedTail: false }
  if (options.maxUnits <= 0 && options.minTurns <= 0) {
    return { items: [], evicted: true, evictedHead: true, evictedTail: true }
  }

  const groups = groupTranscriptIntoAtomicTurns(items, accessors)
  if (groups.length === 0) return { items: [], evicted: false, evictedHead: false, evictedTail: false }

  let firstGroup = 0
  let lastGroup = groups.length - 1

  if (options.keep === 'tail') {
    let retainedTurns = 0
    let retainedUnits = 0
    let groupIndex = groups.length - 1
    while (groupIndex >= 0) {
      const group = groups[groupIndex]!
      retainedTurns += 1
      retainedUnits += group.visualUnits
      firstGroup = groupIndex
      if (retainedTurns >= options.minTurns && retainedUnits >= options.maxUnits) break
      groupIndex -= 1
    }
  } else {
    let retainedTurns = 0
    let retainedUnits = 0
    let groupIndex = 0
    while (groupIndex < groups.length) {
      const group = groups[groupIndex]!
      retainedTurns += 1
      retainedUnits += group.visualUnits
      lastGroup = groupIndex
      if (retainedTurns >= options.minTurns && retainedUnits >= options.maxUnits) break
      groupIndex += 1
    }
  }

  if (options.anchorId) {
    const anchorItemIndex = items.findIndex((item) => accessors.getId(item) === options.anchorId)
    if (anchorItemIndex >= 0) {
      const anchorGroupIndex = groups.findIndex(
        (group) => anchorItemIndex >= group.start && anchorItemIndex < group.end,
      )
      if (anchorGroupIndex >= 0) {
        firstGroup = Math.min(firstGroup, Math.max(0, anchorGroupIndex - 1))
        lastGroup = Math.max(lastGroup, Math.min(groups.length - 1, anchorGroupIndex + 1))
      }
    }
  }

  const start = groups[firstGroup]!.start
  const end = groups[lastGroup]!.end
  const evictedHead = start > 0
  const evictedTail = end < items.length
  return {
    items: items.slice(start, end),
    evicted: evictedHead || evictedTail,
    evictedHead,
    evictedTail,
  }
}
