// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ProviderToolCallReference } from '@shared/providers/providerToolCallReferenceContract'
import type { RuntimeCapabilityDiagnosticOrderAnchor } from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import {
  providerToolCallIdentityKey,
} from '@shared/providers/providerToolCallReference'
import type {
  RuntimeCapabilityModelVisibleResult,
} from '@shared/providers/runtimeCapabilityResultTranscript'
import type {
  RuntimeCapabilityExecutionTracePayload,
} from '@/features/runtime/runtimeTraceRecorder'
import { normalizeProviderRecoveryState } from '@shared/providers/providerRecovery'
import { mergeMessageMeta } from '@/hooks/streamParser'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Serialized history pages recreate objects even when a completed row is unchanged. */
function hasSameMessageValue(left: ChatMessage, right: ChatMessage): boolean {
  if (
    left.id !== right.id
    || left.role !== right.role
    || left.historySequence !== right.historySequence
    || left.timestamp !== right.timestamp
    || left.content !== right.content
    || left.thinking !== right.thinking
  ) {
    return false
  }
  const pending: Array<readonly [unknown, unknown]> = [[left, right]]
  while (pending.length) {
    const [previous, next] = pending.pop()!
    if (Object.is(previous, next)) continue
    if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object'
      || Array.isArray(previous) !== Array.isArray(next)) return false
    if (Array.isArray(previous)) {
      const nextArray = next as unknown[]
      if (previous.length !== nextArray.length) return false
      for (let index = 0; index < previous.length; index += 1) {
        pending.push([previous[index], nextArray[index]])
      }
      continue
    }
    const previousPrototype = Object.getPrototypeOf(previous), nextPrototype = Object.getPrototypeOf(next)
    if (previousPrototype !== nextPrototype || previousPrototype !== Object.prototype && previousPrototype !== null) return false
    const keys = Object.keys(previous)
    if (keys.length !== Object.keys(next).length) return false
    for (const key of keys) {
      if (!Object.hasOwn(next, key)) return false
      pending.push([(previous as Record<string, unknown>)[key], (next as Record<string, unknown>)[key]])
    }
  }
  return true
}

export function countPayloadItems(value: unknown): number {
  return Array.isArray(value) ? value.length : 0
}

export function messagePayloadWeight(message: ChatMessage): number {
  return (message.content?.length ?? 0)
    + (message.thinking?.length ?? 0)
    + countPayloadItems(message.segments) * 100
    + countPayloadItems(message.toolCalls) * 100
    + (message.meta ? 20 : 0)
}

export function mergeTerminalReloadedMessage(
  current: ChatMessage,
  restored: ChatMessage,
  interruptedToolDraftReason = 'Tool arguments were interrupted; the tool was not executed.',
): ChatMessage {
  const restoredWeight = messagePayloadWeight(restored)
  const currentWeight = messagePayloadWeight(current)
  const payloadOwner = restoredWeight >= currentWeight ? restored : current
  const isComplete = restored.isComplete
    || (restoredWeight >= currentWeight ? restored.isComplete : current.isComplete)
  const toolCalls = isComplete && payloadOwner.toolCalls?.some((call) => call.status === 'pending')
    ? payloadOwner.toolCalls.map((call) => (
      call.status === 'pending'
        ? { ...call, status: 'failed' as const, result: call.result ?? interruptedToolDraftReason }
        : call
    ))
    : payloadOwner.toolCalls
  const merged = {
    ...current,
    ...restored,
    // Keep a single payload owner. Mixing flat content from one snapshot with
    // structured segments from another creates protocol-invalid history.
    content: payloadOwner.content,
    thinking: payloadOwner.thinking,
    segments: payloadOwner.segments,
    toolCalls,
    meta: mergeMessageMeta(current.meta, restored.meta),
    isComplete,
  }
  return mergeRuntimeCapabilityObservabilityAcrossReload(current, merged)
}

export function hasInFlightToolCall(message: ChatMessage): boolean {
  if (!Array.isArray(message.toolCalls)) {
    return false
  }
  return message.toolCalls.some((toolCall) =>
    toolCall.status === 'running' || (message.isComplete !== true && toolCall.status === 'pending'),
  )
}

export function mergeRunningToolCallsAcrossReload(
  current: ChatMessage,
  restored: ChatMessage,
): ChatMessage {
  // A completed assistant can still own a running background tool. Preserve
  // that transient Renderer state while adopting the durable row around it.
  const merged = {
    ...restored,
    ...current,
    toolCalls: current.toolCalls,
    segments: current.segments,
    meta: mergeMessageMeta(current.meta, restored.meta),
    isComplete: current.isComplete,
  }
  return mergeRuntimeCapabilityObservabilityAcrossReload(current, merged)
}

export type RuntimeCapabilityChatChainItem = {
  id: string
  traceId?: string
  capabilityId: string
  capabilityName: string
  capabilityKind?: string
  status: string
  ok: boolean
  durationMs?: number
  error?: string
  recoveryPolicy?: unknown
  dispatch?: RuntimeCapabilityExecutionTracePayload['dispatch']
  outputSummary?: unknown
  modelVisibleResult?: RuntimeCapabilityModelVisibleResult
  providerToolCallRef?: ProviderToolCallReference
  orderAnchor?: RuntimeCapabilityDiagnosticOrderAnchor
  diagnostic?: unknown
  timestamp: number
}

export function readRuntimeCapabilityChatChainItems(
  meta: Record<string, unknown> | undefined,
): RuntimeCapabilityChatChainItem[] {
  const chain = meta?.runtimeCapabilityChain
  if (!chain || typeof chain !== 'object' || !Array.isArray((chain as { items?: unknown }).items)) {
    return []
  }

  return (chain as { items: unknown[] }).items.filter((item): item is RuntimeCapabilityChatChainItem => {
    if (!item || typeof item !== 'object') return false
    const candidate = item as Partial<RuntimeCapabilityChatChainItem>
    return (
      typeof candidate.id === 'string'
      && typeof candidate.capabilityId === 'string'
      && typeof candidate.capabilityName === 'string'
      && typeof candidate.status === 'string'
      && typeof candidate.ok === 'boolean'
      && typeof candidate.timestamp === 'number'
    )
  })
}

export function mergeRuntimeCapabilityItems(
  currentItems: RuntimeCapabilityChatChainItem[],
  restoredItems: RuntimeCapabilityChatChainItem[],
): RuntimeCapabilityChatChainItem[] {
  if (currentItems.length === 0 && restoredItems.length === 0) {
    return []
  }
  const merged: RuntimeCapabilityChatChainItem[] = []
  for (const item of [...restoredItems, ...currentItems]) {
    const existingIndex = merged.findIndex((candidate) => (
      (item.traceId && candidate.traceId === item.traceId)
      || candidate.id === item.id
    ))
    if (existingIndex >= 0) {
      merged[existingIndex] = {
        ...merged[existingIndex],
        ...item,
      }
    } else {
      merged.push(item)
    }
  }
  return merged.sort((a, b) => a.timestamp - b.timestamp)
}

export function bridgeSegmentKey(
  segment: NonNullable<ChatMessage['segments']>[number],
): string {
  switch (segment.type) {
    case 'text':
    case 'thinking':
      return `${segment.type}:${segment.content}`
    case 'tool':
      return `tool:${providerToolCallIdentityKey(
        segment.toolCallId,
        segment.providerToolCallRef,
        Object.prototype.hasOwnProperty.call(segment, 'providerToolCallRef'),
      )}`
    case 'runtime-capability':
      return `runtime-capability:${segment.itemId}`
    case 'reasoning-summary':
      return `reasoning-summary:${JSON.stringify(segment.fold)}`
    case 'context-compaction':
      return `context-compaction:${JSON.stringify(segment.fold)}`
    default:
      return JSON.stringify(segment)
  }
}

export function isSameBridgeSegment(
  left: NonNullable<ChatMessage['segments']>[number],
  right: NonNullable<ChatMessage['segments']>[number],
): boolean {
  return bridgeSegmentKey(left) === bridgeSegmentKey(right)
}

export function mergeRuntimeCapabilityMetaAcrossReload(
  current: ChatMessage,
  restored: ChatMessage,
) {
  const currentItems = readRuntimeCapabilityChatChainItems(current.meta)
  const restoredItems = readRuntimeCapabilityChatChainItems(restored.meta)
  const mergedItems = mergeRuntimeCapabilityItems(currentItems, restoredItems)
  const baseMeta = mergeMessageMeta(current.meta, restored.meta)
  if (mergedItems.length === 0) {
    return baseMeta
  }
  const baseChain = baseMeta?.runtimeCapabilityChain
  return {
    ...(baseMeta ?? {}),
    runtimeCapabilityChain: {
      ...(isRecord(baseChain) ? baseChain : {}),
      items: mergedItems,
    },
  }
}

export function mergeRuntimeCapabilitySegmentsAcrossReload(
  current: ChatMessage,
  restored: ChatMessage,
): ChatMessage['segments'] {
  const currentSegments = current.segments ?? []
  const currentRuntimeSegments = currentSegments.filter(
    (segment) => segment.type === 'runtime-capability',
  )
  if (currentRuntimeSegments.length === 0) {
    return restored.segments
  }
  const restoredSegments = restored.segments ?? []
  const restoredRuntimeIds = new Set(
    restoredSegments
      .filter((segment) => segment.type === 'runtime-capability')
      .map((segment) => segment.itemId),
  )
  const missingRuntimeSegments = currentRuntimeSegments.filter(
    (segment) => !restoredRuntimeIds.has(segment.itemId),
  )
  if (missingRuntimeSegments.length === 0) {
    return restored.segments
  }
  if (restoredSegments.length === 0) {
    return [...currentSegments]
  }
  const missingRuntimeIds = new Set(missingRuntimeSegments.map((segment) => segment.itemId))
  const result: NonNullable<ChatMessage['segments']> = []
  let restoredCursor = 0

  for (const currentSegment of currentSegments) {
    if (
      currentSegment.type === 'runtime-capability'
      && missingRuntimeIds.has(currentSegment.itemId)
    ) {
      result.push(currentSegment)
      continue
    }

    const restoredIndex = restoredSegments.findIndex((restoredSegment, index) => (
      index >= restoredCursor && isSameBridgeSegment(restoredSegment, currentSegment)
    ))
    if (restoredIndex < 0) {
      continue
    }
    result.push(...restoredSegments.slice(restoredCursor, restoredIndex + 1))
    restoredCursor = restoredIndex + 1
  }

  result.push(...restoredSegments.slice(restoredCursor))
  return result
}

export function hasRuntimeCapabilityObservability(message: ChatMessage): boolean {
  return readRuntimeCapabilityChatChainItems(message.meta).length > 0
    || (message.segments ?? []).some((segment) => segment.type === 'runtime-capability')
}

export function mergeRuntimeCapabilityObservabilityAcrossReload(
  current: ChatMessage,
  restored: ChatMessage,
): ChatMessage {
  if (!hasRuntimeCapabilityObservability(current)) {
    return restored
  }
  return {
    ...restored,
    segments: mergeRuntimeCapabilitySegmentsAcrossReload(current, restored),
    meta: mergeRuntimeCapabilityMetaAcrossReload(current, restored),
  }
}

/**
 * Core persists one assistant row per sampling iteration, while the live stream
 * accumulates the whole turn under the final row's id. Once the live tool calls
 * already belong to other restored rows, the restored row is the authority:
 * keeping the heavier live payload (or its runtime chain) would replay the
 * earlier iterations a second time under the final id.
 */
function liveTurnSpansOtherRestoredRows(
  current: ChatMessage,
  restored: ChatMessage,
  restoredToolCallOwners: ReadonlyMap<string, string>,
): boolean {
  return (current.toolCalls ?? []).some((toolCall) => {
    const owner = restoredToolCallOwners.get(toolCall.id)
    return owner !== undefined && owner !== restored.id
  })
}

function collectRestoredMultiStepTurnIds(restored: readonly ChatMessage[]): Set<string> {
  const multiStepIds = new Set<string>()
  let turnAssistantIds: string[] = []
  const flush = () => {
    if (turnAssistantIds.length >= 2) {
      for (const id of turnAssistantIds) multiStepIds.add(id)
    }
    turnAssistantIds = []
  }
  for (const row of restored) {
    if (row.role === 'user') {
      flush()
    } else if (row.role === 'assistant') {
      turnAssistantIds.push(row.id)
    }
  }
  flush()
  return multiStepIds
}

function consumeLeadingSegmentTextPrefix(
  segments: NonNullable<ChatMessage['segments']>,
  kind: 'text' | 'thinking',
  prefix: string,
): NonNullable<ChatMessage['segments']> {
  if (!prefix) return segments
  let remainingPrefix = prefix
  const out: NonNullable<ChatMessage['segments']> = []
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!
    if (!remainingPrefix || segment.type !== kind) {
      out.push(segment)
      continue
    }
    if (remainingPrefix.startsWith(segment.content)) {
      remainingPrefix = remainingPrefix.slice(segment.content.length)
      continue
    }
    if (segment.content.startsWith(remainingPrefix)) {
      const rest = segment.content.slice(remainingPrefix.length)
      remainingPrefix = ''
      if (rest) out.push({ ...segment, content: rest })
      continue
    }
    out.push(segment, ...segments.slice(i + 1))
    return out
  }
  return out
}

function forwardLiveToolProgressAndTrimPersistedPrefix(
  liveMessage: ChatMessage,
  restored: readonly ChatMessage[],
  byId: Map<string, ChatMessage>,
  restoredToolCallOwners: ReadonlyMap<string, string>,
  terminal: boolean,
): ChatMessage | null {
  const ownedCallIds = new Set<string>()
  const ownedCallKeys = new Set<string>()
  const ownerRowIds = new Set<string>()
  for (const liveCall of liveMessage.toolCalls ?? []) {
    const ownerId = restoredToolCallOwners.get(liveCall.id)
    if (!ownerId || ownerId === liveMessage.id) continue
    ownedCallIds.add(liveCall.id)
    ownedCallKeys.add(
      providerToolCallIdentityKey(
        liveCall.id,
        liveCall.providerToolCallRef,
        Object.prototype.hasOwnProperty.call(liveCall, 'providerToolCallRef'),
      ),
    )
    ownerRowIds.add(ownerId)
    const ownerRow = byId.get(ownerId)
    if (ownerRow?.toolCalls) {
      let updated = false
      const nextCalls = ownerRow.toolCalls.map((persistedCall) => {
        if (persistedCall.id !== liveCall.id) return persistedCall
        const fresherInFlight = (persistedCall.status === 'pending' || persistedCall.status === 'running')
          && (
            liveCall.status !== persistedCall.status
            || liveCall.result !== undefined && persistedCall.result === undefined
            || liveCall.displayJson !== undefined && liveCall.displayJson !== persistedCall.displayJson
          )
        if (!fresherInFlight) return persistedCall
        updated = true
        return { ...persistedCall, ...liveCall }
      })
      if (updated) {
        byId.set(ownerId, { ...ownerRow, toolCalls: nextCalls })
      }
    }
  }
  if (ownedCallIds.size === 0) return liveMessage

  // Include all restored assistant step rows in the active turn (after the latest user row)
  // so tool-less intermediate steps and activities are also deduplicated cleanly.
  let lastUserIndex = -1
  for (let index = restored.length - 1; index >= 0; index -= 1) {
    if (restored[index]?.role === 'user') {
      lastUserIndex = index
      break
    }
  }
  const activeTurnSteps = restored
    .slice(lastUserIndex + 1)
    .filter((row) => row.role === 'assistant' && row.id !== liveMessage.id)
  for (const stepRow of activeTurnSteps) {
    ownerRowIds.add(stepRow.id)
    for (const call of stepRow.toolCalls ?? []) {
      ownedCallIds.add(call.id)
      ownedCallKeys.add(
        providerToolCallIdentityKey(
          call.id,
          call.providerToolCallRef,
          Object.prototype.hasOwnProperty.call(call, 'providerToolCallRef'),
        ),
      )
    }
  }

  const ownedActivityIds = new Set<string>()
  const ownedRuntimeItemIds = new Set<string>()
  for (const ownerId of ownerRowIds) {
    const ownerRow = byId.get(ownerId)
    if (!ownerRow) continue
    for (const seg of ownerRow.segments ?? []) {
      if (seg.type === 'provider_activity') ownedActivityIds.add(seg.activityId)
      if (seg.type === 'runtime-capability') ownedRuntimeItemIds.add(seg.itemId)
    }
    const activities = ownerRow.meta?.providerActivities
    if (Array.isArray(activities)) {
      for (const activity of activities) {
        if (isRecord(activity) && typeof activity.id === 'string') ownedActivityIds.add(activity.id)
      }
    }
    for (const item of readRuntimeCapabilityChatChainItems(ownerRow.meta)) {
      ownedRuntimeItemIds.add(item.id)
    }
  }

  const liveChainItems = readRuntimeCapabilityChatChainItems(liveMessage.meta)
  for (const item of liveChainItems) {
    const refCallId = item.providerToolCallRef?.toolCallId
    if (refCallId && ownedCallIds.has(refCallId)) {
      ownedRuntimeItemIds.add(item.id)
    }
  }

  const sourceSegments: NonNullable<ChatMessage['segments']> = liveMessage.segments
    ? [...liveMessage.segments]
    : [
        ...(liveMessage.thinking ? [{ type: 'thinking' as const, content: liveMessage.thinking }] : []),
        ...(liveMessage.content ? [{ type: 'text' as const, content: liveMessage.content }] : []),
      ]
  let lastOwnedAnchorIndex = -1
  let lastOwnedStepId: string | undefined
  for (let index = 0; index < sourceSegments.length; index += 1) {
    const seg = sourceSegments[index]!
    if (seg.type === 'tool') {
      const key = providerToolCallIdentityKey(
        seg.toolCallId,
        seg.providerToolCallRef,
        Object.prototype.hasOwnProperty.call(seg, 'providerToolCallRef'),
      )
      if (ownedCallIds.has(seg.toolCallId) || ownedCallKeys.has(key)) {
        lastOwnedAnchorIndex = index
        lastOwnedStepId = restoredToolCallOwners.get(seg.toolCallId) ?? lastOwnedStepId
      }
    } else if (seg.type === 'provider_activity' && ownedActivityIds.has(seg.activityId)) {
      lastOwnedAnchorIndex = index
    } else if (seg.type === 'runtime-capability' && ownedRuntimeItemIds.has(seg.itemId)) {
      lastOwnedAnchorIndex = index
    }
  }

  let remainingSegments = (
    lastOwnedAnchorIndex >= 0 ? sourceSegments.slice(lastOwnedAnchorIndex + 1) : sourceSegments
  ).filter((seg) => !(seg.type === 'runtime-capability' && ownedRuntimeItemIds.has(seg.itemId)))

  // If any restored step after lastOwnedStepId had trailing text/thinking without tools,
  // consume that prefix from the remaining segments as well.
  const startAfterStepIdx = lastOwnedStepId
    ? activeTurnSteps.findIndex((row) => row.id === lastOwnedStepId)
    : -1
  const trailingToollessSteps = startAfterStepIdx >= 0
    ? activeTurnSteps.slice(startAfterStepIdx + 1)
    : activeTurnSteps.filter((row) => !(row.toolCalls?.length))
  for (const stepRow of trailingToollessSteps) {
    if (stepRow.thinking) {
      remainingSegments = consumeLeadingSegmentTextPrefix(remainingSegments, 'thinking', stepRow.thinking)
    }
    if (stepRow.content) {
      remainingSegments = consumeLeadingSegmentTextPrefix(remainingSegments, 'text', stepRow.content)
    }
  }

  const remainingToolCalls = (liveMessage.toolCalls ?? []).filter((call) => !ownedCallIds.has(call.id))
  const nextContent = remainingSegments
    .filter((seg): seg is Extract<typeof seg, { type: 'text' }> => seg.type === 'text')
    .map((seg) => seg.content)
    .join('')
  const nextThinking = remainingSegments
    .filter((seg): seg is Extract<typeof seg, { type: 'thinking' }> => seg.type === 'thinking')
    .map((seg) => seg.content)
    .join('')

  let nextMeta = liveMessage.meta ? { ...liveMessage.meta } : undefined
  // A committed tool step proves that its sampling request recovered. A retry
  // in the next sampling request still belongs to the live shell.
  const recovery = normalizeProviderRecoveryState(nextMeta?.providerRecovery)
  if (nextMeta && recovery?.turnSequence && liveMessage.toolCalls?.some(call =>
    ownedCallIds.has(call.id) && call.providerToolCallRef?.turnSequence === recovery.turnSequence)) {
    nextMeta.providerRecovery = null
  }
  if (nextMeta && Array.isArray(nextMeta.providerActivities)) {
    const filteredActivities = nextMeta.providerActivities.filter(
      (activity) => !(isRecord(activity) && typeof activity.id === 'string' && ownedActivityIds.has(activity.id)),
    )
    if (filteredActivities.length > 0) nextMeta.providerActivities = filteredActivities
    else delete nextMeta.providerActivities
  }
  if (nextMeta && isRecord(nextMeta.runtimeCapabilityChain)) {
    const filteredItems = liveChainItems.filter((item) => !ownedRuntimeItemIds.has(item.id))
    if (filteredItems.length > 0) {
      nextMeta.runtimeCapabilityChain = { ...nextMeta.runtimeCapabilityChain, items: filteredItems }
    } else {
      delete nextMeta.runtimeCapabilityChain
    }
  }
  if (nextMeta && Object.keys(nextMeta).length === 0) nextMeta = undefined

  if (
    (liveMessage.isComplete === true || terminal && activeTurnSteps.some(row => row.isComplete === true))
    && remainingSegments.length === 0
    && remainingToolCalls.length === 0
    && !nextContent
    && !nextThinking
    && !nextMeta?.turnError
    && !nextMeta?.turnOutcome
  ) {
    return null
  }

  return {
    ...liveMessage,
    content: nextContent,
    thinking: nextThinking || undefined,
    segments: remainingSegments,
    toolCalls: remainingToolCalls.length > 0 ? remainingToolCalls : undefined,
    meta: nextMeta,
  }
}

function adoptPersistedToolResults(current: ChatMessage, restored: ChatMessage | undefined): ChatMessage {
  if (!current.toolCalls?.length || !restored?.toolCalls?.some(call => call.resultReadback)) return current
  const keyOf = (call: NonNullable<ChatMessage['toolCalls']>[number]) =>
    providerToolCallIdentityKey(call.id, call.providerToolCallRef, Object.hasOwn(call, 'providerToolCallRef'))
  const receipts = new Map(restored.toolCalls.filter(call => call.status === 'completed' && call.resultReadback).map(call => [keyOf(call), call]))
  let changed = false
  const toolCalls = current.toolCalls.map(call => {
    const persisted = receipts.get(keyOf(call))
    const receipt = persisted?.resultReadback
    if (call.status !== 'completed' || !persisted || call.name !== persisted.name || !receipt) return call
    const previousReceipt = call.resultReadback
    if (call.result === persisted.result && previousReceipt?.resultVersion === receipt.resultVersion
      && previousReceipt.messageId === receipt.messageId && previousReceipt.historySequence === receipt.historySequence
      && previousReceipt.sessionId === receipt.sessionId && previousReceipt.toolCallId === receipt.toolCallId) return call
    changed = true
    return { ...call, result: persisted.result, resultReadback: receipt }
  })
  return changed ? { ...current, toolCalls } : current
}

export function mergeReloadedMessages(
  current: ChatMessage[],
  restored: ChatMessage[],
  terminal = false,
): ChatMessage[] {
  const byId = new Map(restored.map((message) => [message.id, message]))
  const restoredToolCallOwners = new Map<string, string>()
  for (const message of restored) {
    for (const toolCall of message.toolCalls ?? []) restoredToolCallOwners.set(toolCall.id, message.id)
  }
  const restoredMultiStepTurnIds = collectRestoredMultiStepTurnIds(restored)
  const rendererOrdinal = new Map<string, number>()
  for (const message of [...current, ...restored]) {
    if (!rendererOrdinal.has(message.id)) {
      rendererOrdinal.set(message.id, rendererOrdinal.size)
    }
  }
  for (const live of current) {
    const restoredMessage = byId.get(live.id)
    const message = adoptPersistedToolResults(live, restoredMessage)
    if (message.isComplete === true && restoredMessage?.isComplete === true && hasSameMessageValue(message, restoredMessage)) {
      byId.set(message.id, message)
    } else if (message.isComplete === false && restoredMessage?.isComplete === true) {
      if (
        !liveTurnSpansOtherRestoredRows(message, restoredMessage, restoredToolCallOwners)
        && !restoredMultiStepTurnIds.has(restoredMessage.id)
      ) {
        byId.set(message.id, mergeTerminalReloadedMessage(message, restoredMessage))
      }
    } else if (message.isComplete === true && restoredMessage?.isComplete === false) {
      byId.set(message.id, message)
    } else if (message.isComplete === false || !restoredMessage) {
      if (!restoredMessage && message.role === 'assistant' && liveTurnSpansOtherRestoredRows(message, message, restoredToolCallOwners)) {
        const trimmed = forwardLiveToolProgressAndTrimPersistedPrefix(message, restored, byId, restoredToolCallOwners, terminal)
        if (trimmed) byId.set(trimmed.id, trimmed)
      } else {
        byId.set(message.id, message)
      }
    } else if (
      hasInFlightToolCall(message)
      && !liveTurnSpansOtherRestoredRows(message, restoredMessage, restoredToolCallOwners)
      && (
        !restoredMultiStepTurnIds.has(restoredMessage.id)
        || (restoredMessage.toolCalls ?? []).some((rc) => (message.toolCalls ?? []).some((mc) => mc.id === rc.id))
      )
    ) {
      byId.set(message.id, mergeRunningToolCallsAcrossReload(message, restoredMessage))
    } else if (
      hasRuntimeCapabilityObservability(message)
      && !liveTurnSpansOtherRestoredRows(message, restoredMessage, restoredToolCallOwners)
      && !restoredMultiStepTurnIds.has(restoredMessage.id)
    ) {
      byId.set(message.id, mergeRuntimeCapabilityObservabilityAcrossReload(message, restoredMessage))
    }
  }
  return [...byId.values()].sort((left, right) => {
    const leftSequence = Number.isSafeInteger(left.historySequence) && left.historySequence! > 0
      ? left.historySequence!
      : null
    const rightSequence = Number.isSafeInteger(right.historySequence) && right.historySequence! > 0
      ? right.historySequence!
      : null
    if (leftSequence !== null && rightSequence !== null) {
      return leftSequence - rightSequence
    }
    if (leftSequence !== null) return -1
    if (rightSequence !== null) return 1
    // Rows without a Main sequence are optimistic/in-flight Renderer rows.
    // Keep their local append order; timestamps are not durable history order.
    return (rendererOrdinal.get(left.id) ?? 0) - (rendererOrdinal.get(right.id) ?? 0)
  })
}

/**
 * Merges a freshly loaded authoritative suffix after its history revision has
 * changed. Durable rows absent from that suffix belong to the stale snapshot;
 * only Renderer rows that have not yet received a Main sequence may survive.
 */
export function mergeAuthoritativeReloadedMessages(
  current: ChatMessage[],
  restored: ChatMessage[],
): ChatMessage[] {
  const restoredIds = new Set(restored.map((message) => message.id))
  const mergeableCurrent = current.filter((message) => (
    restoredIds.has(message.id)
    || !Number.isSafeInteger(message.historySequence)
    || message.historySequence! < 1
  ))
  return mergeReloadedMessages(mergeableCurrent, restored)
}
