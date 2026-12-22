// SPDX-License-Identifier: MPL-2.0
import { readVoiceDelegatedTurnMetadata } from '@shared/contracts/voiceRouting'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { buildChatRenderParts, type ActivityTimelineItem, type ChatRenderPart } from '@/features/chat/activity/chatRenderParts'
import type { WebSource } from '@shared/runtime/readback/webSources'
import { readProviderActivitySources, readRuntimeWebToolSources, readWebToolSources } from '../attachments/webSourcesProjection'
import { readMessageProviderActivities, readProviderIncompletePresentation } from './providerActivityPresentation'
import type { TurnArtifactDelivery } from '../attachments/artifactDeliveryPresentation'

function isSyntheticIncompleteOutcomeTail(members: readonly ChatMessage[], index: number): boolean {
  if (index < 0 || index !== members.length - 2) return false
  const current = members[index]
  const incomplete = readProviderIncompletePresentation(current)
  if (!incomplete || incomplete.kind === 'persistence' || !current.toolCalls?.length) return false
  const tail = members[index + 1]
  const tailIncomplete = readProviderIncompletePresentation(tail)
  return Boolean(
    tailIncomplete
    && tailIncomplete.kind !== 'persistence'
    && tailIncomplete.reason === incomplete.reason
    && !tail.meta?.retryOf
    && !tail.content.trim()
    && !tail.thinking?.trim()
    && !tail.toolCalls?.length
    && readMessageProviderActivities(tail).length === 0,
  )
}

export interface ReplySupersessionOptions {
  /** True when an in-flight retry/continuation has already superseded a settled incomplete/error tail before stream_start arrives. */
  readonly trailingIncompleteSuperseded?: boolean
}

/**
 * 同一轮回复里，已被后续重试或新尝试接替的未完成采样/空错误占位不再重复展示，
 * 后台数据库与历史消息完整保留。
 */
export function isSupersededReplyMember(
  members: readonly ChatMessage[],
  index: number,
  options?: ReplySupersessionOptions,
): boolean {
  if (index < 0 || index >= members.length) return false
  if (index === members.length - 1 && !options?.trailingIncompleteSuperseded) return false
  const message = members[index]
  if (readVoiceDelegatedTurnMetadata(message.meta)) return false
  const incomplete = readProviderIncompletePresentation(message)
  if (incomplete) {
    return incomplete.kind !== 'persistence' && (
      index === members.length - 1 || !isSyntheticIncompleteOutcomeTail(members, index)
    )
  }
  return message.isComplete !== false
    && !message.content.trim()
    && !message.thinking?.trim()
    && !message.toolCalls?.length
    && readMessageProviderActivities(message).length === 0
    && buildChatRenderParts(message).some((part) => part.type === 'turn-error')
}

export interface LiveVoiceCallTurnEntry {
  readonly turnIndex: number
  readonly userMessage?: ChatMessage | undefined
  readonly assistantMessages: readonly ChatMessage[]
}

/**
 * 消息列的显示块。
 * 同一轮里连续的 assistant 消息（Core 每一次模型迭代都会追加一条）拼成一条回复，
 * 与产出物/来源沿用的「遇到用户消息才换轮」规则一致；用户回合和可见系统记录各自独立。
 */
export type ChatDisplayBlock =
  | { kind: 'user'; message: ChatMessage }
  | { kind: 'system'; message: ChatMessage }
  | { kind: 'reply'; members: ChatMessage[] }
  | {
      kind: 'voice-call'
      callId: string
      callStartedAt: number
      channelBadge?: string | undefined
      messages: ChatMessage[]
      turns: LiveVoiceCallTurnEntry[]
    }

export type ChatTurnDisplayBlock = Exclude<ChatDisplayBlock, { kind: 'voice-call' }>

// Intern the immutable prefix as grouping already visits each member. A changed
// middle member takes a different edge, even when both ends have the same IDs.
type PrefixNode = { next: WeakMap<ChatMessage, PrefixNode> }
const firstPrefix: PrefixNode = { next: new WeakMap() }
const prefixByMembers = new WeakMap<readonly ChatMessage[], PrefixNode>()
function extendPrefix(prefix: PrefixNode, member: ChatMessage) {
  let next = prefix.next.get(member)
  if (!next) { next = { next: new WeakMap() }; prefix.next.set(member, next) }
  return next
}

/** Replacing exactly the tail preserves the grouping witness, including after skipped frames. */
export function replaceReplyTail(members: readonly ChatMessage[], tail: ChatMessage): ChatMessage[] {
  const updated = members.slice()
  updated[updated.length - 1] = tail
  const prefix = prefixByMembers.get(members)
  if (prefix) prefixByMembers.set(updated, prefix)
  return updated
}

export function groupChatMessagesForDisplay(
  messages: readonly ChatMessage[],
  breakAfter: (message: ChatMessage) => boolean = () => false,
): ChatTurnDisplayBlock[] {
  const blocks: ChatTurnDisplayBlock[] = []
  let reply: ChatMessage[] | null = null
  let prefix = firstPrefix
  for (const message of messages) {
    if (message.role === 'assistant') {
      if (reply) {
        prefix = extendPrefix(prefix, reply[reply.length - 1]!)
        reply.push(message)
      } else {
        prefix = firstPrefix
        reply = [message]
        blocks.push({ kind: 'reply', members: reply })
      }
      prefixByMembers.set(reply, prefix)
      // 历史回退/清空上下文的分界线之后是新的回复块，分界线始终落在一条回复的末尾。
      if (breakAfter(message)) reply = null
      continue
    }
    reply = null
    blocks.push({ kind: message.role === 'user' ? 'user' : 'system', message })
  }
  return blocks
}

export type ReplyTimelineEntry = { messageId: string; part: ChatRenderPart }

function isActivityTimelineItem(part: ChatRenderPart): part is ActivityTimelineItem {
  return part.type === 'thinking'
    || part.type === 'tool-call'
    || part.type === 'tool-group'
    || part.type === 'plan-tool-chain'
    || part.type === 'runtime-capability-chain'
    || part.type === 'provider_activity'
    || part.type === 'context-compaction'
}

/**
 * 把一条回复里所有成员的渲染片段接成一条时间线。
 * 相邻的思考/工具活动即使跨越消息边界也合成一个 `activity-timeline`（折叠后只占一行），
 * 正文、错误和各类折叠摘要原样保留；每个片段记住归属消息，便于渲染层挂回 `data-message-id`。
 */
export function buildReplyTimeline(
  members: readonly ChatMessage[],
  options?: ReplySupersessionOptions,
): ReplyTimelineEntry[] {
  return buildTimelineRange(members, 0, members.length, options)
}

function providerActivitiesInRange(members: readonly ChatMessage[], start: number, end: number, options?: ReplySupersessionOptions) {
  const finalActivities = new Map<string, ReturnType<typeof readMessageProviderActivities>[number]>()
  for (let index = start; index < end; index++) {
    if (isSupersededReplyMember(members, index, options)) continue
    for (const activity of readMessageProviderActivities(members[index]!)) finalActivities.set(activity.id, activity)
  }
  return finalActivities
}

type ProviderLocations = Map<string, { entry: number; item: number }>
function buildTimelineRange(members: readonly ChatMessage[], start: number, end: number, options?: ReplySupersessionOptions,
  finalActivities = providerActivitiesInRange(members, start, end, options),
  prefix?: { locations: ProviderLocations; activities: ReturnType<typeof providerActivitiesInRange> },
) {
  const entries: ReplyTimelineEntry[] = []
  const seenActivities = new Set<string>()
  let run: { messageId: string; key: string; items: ActivityTimelineItem[] } | null = null
  const flush = () => {
    if (run) entries.push({ messageId: run.messageId, part: { type: 'activity-timeline', key: run.key, items: run.items } })
    run = null
  }
  for (let index = start; index < end; index += 1) {
    const message = members[index]
    const superseded = isSupersededReplyMember(members, index, options)
    const omitDuplicateIncomplete = !superseded && isSyntheticIncompleteOutcomeTail(members, index)
    for (const part of buildChatRenderParts(message)) {
      if (superseded) {
        if (part.type === 'context-compaction-fold') {
          flush()
          entries.push({ messageId: message.id, part })
          continue
        }
        const compactionItems = part.type === 'activity-timeline'
          ? part.items.filter((item) => item.type === 'context-compaction')
          : part.type === 'context-compaction'
            ? [part]
            : []
        if (compactionItems.length === 0) continue
        run ??= { messageId: message.id, key: `${message.id}:${part.key}`, items: [] }
        run.items.push(...compactionItems.map((item) => ({ ...item, key: `${message.id}:${item.key}` })))
        continue
      }
      if (omitDuplicateIncomplete && part.type === 'provider-incomplete') continue
      const rawItems = part.type === 'activity-timeline' ? part.items : isActivityTimelineItem(part) ? [part] : null
      const items = rawItems?.flatMap((item): ActivityTimelineItem[] => {
        if (item.type !== 'provider_activity') return [item]
        if (seenActivities.has(item.activity.id) || prefix?.locations.has(item.activity.id)) return []
        seenActivities.add(item.activity.id)
        return [{ ...item, activity: finalActivities.get(item.activity.id) ?? prefix?.activities.get(item.activity.id) ?? item.activity }]
      }) ?? null
      if (!items) {
        flush()
        entries.push({ messageId: message.id, part })
        continue
      }
      if (items.length === 0) continue
      run ??= { messageId: message.id, key: `${message.id}:${part.key}`, items: [] }
      // 不同消息的片段 key 可能重名（segment-thinking-0），带上消息 id 才能在同一段里稳定区分。
      run.items.push(...items.map((item) => ({ ...item, key: `${message.id}:${item.key}` })))
    }
  }
  flush()
  return entries
}

/** One mounted reply retains only its current settled prefix. Provider updates
 * that replace a previously displayed activity must still project across the boundary. */
export function createReplyTimelineProjector() {
  let previous: { prefix: PrefixNode; synthetic: boolean; entries: ReplyTimelineEntry[]; locations: ProviderLocations; activities: ReturnType<typeof providerActivitiesInRange> } | undefined
  return (members: readonly ChatMessage[], options?: ReplySupersessionOptions) => {
    const prefix = prefixByMembers.get(members)
    if (!prefix || members.length < 2) return buildReplyTimeline(members, options)
    const last = members.length - 1
    const synthetic = isSyntheticIncompleteOutcomeTail(members, last - 1)
    if (!previous || previous.prefix !== prefix || previous.synthetic !== synthetic) {
      const activities = providerActivitiesInRange(members, 0, last, options)
      const entries = buildTimelineRange(members, 0, last, options, activities)
      const locations: ProviderLocations = new Map()
      entries.forEach(({ part }, entry) => {
        if (part.type === 'activity-timeline') part.items.forEach((step, item) => {
          if (step.type === 'provider_activity') locations.set(step.activity.id, { entry, item })
        })
      })
      previous = { prefix, synthetic, entries, locations, activities }
    }
    const updates = providerActivitiesInRange(members, last, members.length, options)
    const tail = buildTimelineRange(members, last, members.length, options, updates, previous)
    let entries = previous.entries
    for (const activity of updates.values()) {
      const at = previous.locations.get(activity.id)
      if (!at) continue
      const entry = entries[at.entry]!
      if (entry.part.type !== 'activity-timeline') continue
      const step = entry.part.items[at.item]!
      if (step.type !== 'provider_activity') continue
      if (entries === previous.entries) entries = entries.slice()
      const items = entry.part.items.slice()
      items[at.item] = { ...step, activity }
      entries[at.entry] = { ...entry, part: { ...entry.part, items } }
    }
    if (!tail.length) return entries
    const left = entries.at(-1), right = tail[0]!
    if (left?.part.type === 'activity-timeline' && right.part.type === 'activity-timeline') {
      const merged = { ...left, part: { ...left.part, items: left.part.items.concat(right.part.items) } }
      return [...entries.slice(0, -1), merged, ...tail.slice(1)]
    }
    return entries.concat(tail)
  }
}

/** Tool ownership depends on the member ID and immutable tool list. A text
 * delta can replace the tail message without changing either of those facts. */
export function createReplyMemberProjector() {
  let previous: { key: PrefixNode | undefined; synthetic: boolean; active: ChatMessage[]; tools: ChatMessage[] } | undefined
  let lastTools: { prefix: ChatMessage[]; id: string; calls: ChatMessage['toolCalls']; members: ChatMessage[] } | undefined
  return (members: readonly ChatMessage[], options?: ReplySupersessionOptions) => {
    const end = members.length - 1
    const key = prefixByMembers.get(members)
    const synthetic = end > 0 && isSyntheticIncompleteOutcomeTail(members, end - 1)
    if (!key || !previous || previous.key !== key || previous.synthetic !== synthetic) {
      const active = members.slice(0, end).filter((_, index) => !isSupersededReplyMember(members, index, options))
      previous = { key, synthetic, active, tools: active.filter(member => member.toolCalls?.length) }
    }
    const tail = members[end]
    const include = tail && !isSupersededReplyMember(members, end, options)
    const activeMembers = include ? previous.active.concat(tail) : previous.active
    if (!include || !tail.toolCalls?.length) return { activeMembers, toolMembers: previous.tools }
    if (!lastTools || lastTools.prefix !== previous.tools || lastTools.calls !== tail.toolCalls || lastTools.id !== tail.id) {
      lastTools = { prefix: previous.tools, calls: tail.toolCalls, id: tail.id, members: previous.tools.concat(tail) }
    }
    return { activeMembers, toolMembers: lastTools.members }
  }
}

export type ReplyTimelineSplit = { leading: ReplyTimelineEntry[]; inline: ReplyTimelineEntry[]; trailing: ReplyTimelineEntry[] }

const callsByPart = new WeakMap<ChatRenderPart, readonly string[]>()
export function replyPartToolCallIds(part: ChatRenderPart): readonly string[] {
  const cached = callsByPart.get(part)
  if (cached) return cached
  const items = part.type === 'activity-timeline' ? part.items : isActivityTimelineItem(part) ? [part] : []
  const calls = items.flatMap(item => 'toolCall' in item ? [item.toolCall.id] : 'toolCalls' in item ? item.toolCalls.map(call => call.id) : [])
  callsByPart.set(part, calls)
  return calls
}

export function createArtifactPlacementProjector() {
  let previous: { deliveries: readonly TurnArtifactDelivery[]; parts: ChatRenderPart[]; placement: ReturnType<typeof placeArtifactDeliveries> } | undefined
  return (entries: readonly ReplyTimelineEntry[], deliveries: readonly TurnArtifactDelivery[]) => {
    const parts = deliveries.length ? entries.map(entry => entry.part).filter(part => replyPartToolCallIds(part).length) : []
    if (previous && previous.deliveries === deliveries && previous.parts.length === parts.length &&
      parts.every((part, index) => previous!.parts[index] === part)) return previous.placement
    const placement = placeArtifactDeliveries(entries, deliveries)
    previous = { deliveries, parts, placement }
    return placement
  }
}

/**
 * 压缩折叠不属于回复正文：跑在最前的（压缩发生在这条回复之前）和拖在最后的各自单独成行，
 * 夹在中间的原位保留。
 */
export function splitCompactionFolds(entries: readonly ReplyTimelineEntry[]): ReplyTimelineSplit {
  const isFold = (entry: ReplyTimelineEntry) => entry.part.type === 'context-compaction-fold'
  let start = 0
  while (start < entries.length && isFold(entries[start])) start += 1
  let end = entries.length
  while (end > start && isFold(entries[end - 1])) end -= 1
  return { leading: entries.slice(0, start), inline: entries.slice(start, end), trailing: entries.slice(end) }
}

/**
 * 交付卡的就地落点：每一处交付挂到「包含那次交付调用」的活动片段之后，卡片把活动切成两段。
 * 定位不到调用的（历史记录没有留下调用身份）算 unplaced，交给回复底部的兼容槽位，不猜位置。
 */
export function placeArtifactDeliveries(
  entries: readonly ReplyTimelineEntry[],
  deliveries: readonly TurnArtifactDelivery[],
): { byEntryKey: Map<string, TurnArtifactDelivery[]>; unplaced: TurnArtifactDelivery[] } {
  if (!deliveries.length) return { byEntryKey: new Map(), unplaced: [] }
  const entryByToolCallId = new Map<string, string>()
  for (const entry of entries) {
    const part = entry.part
    for (const id of replyPartToolCallIds(part)) entryByToolCallId.set(id, part.key)
  }
  const byEntryKey = new Map<string, TurnArtifactDelivery[]>()
  const unplaced: TurnArtifactDelivery[] = []
  for (const delivery of deliveries) {
    const key = entryByToolCallId.get(delivery.toolCallId)
    if (!key) {
      unplaced.push(delivery)
      continue
    }
    const group = byEntryKey.get(key)
    if (group) group.push(delivery)
    else byEntryKey.set(key, [delivery])
  }
  return { byEntryKey, unplaced }
}

/** 每段活动自己搜到 / 读到的来源，按活动片段 key 归属；挂在它那一行尾部，而不是沉到回复底部。 */
const sourcesByPart = new WeakMap<ChatRenderPart, WebSource[]>()

export function collectActivitySources(entries: readonly ReplyTimelineEntry[]): Map<string, WebSource[]> {
  const result = new Map<string, WebSource[]>()
  for (const entry of entries) {
    const part = entry.part
    const cached = sourcesByPart.get(part)
    if (cached) {
      if (cached.length) result.set(part.key, cached)
      continue
    }
    const items = part.type === 'activity-timeline' ? part.items : isActivityTimelineItem(part) ? [part] : []
    const sources = new Map<string, WebSource>()
    for (const item of items) {
      const found = 'toolCall' in item ? [readWebToolSources(item.toolCall)]
        : 'toolCalls' in item ? item.toolCalls.map(readWebToolSources)
          : item.type === 'runtime-capability-chain' ? item.items.map(readRuntimeWebToolSources) : []
      if (item.type === 'provider_activity') found.push(readProviderActivitySources(item.activity))
      for (const source of found.flatMap((web) => web?.sources ?? [])) sources.set(source.id, source)
    }
    const values = [...sources.values()]
    sourcesByPart.set(part, values)
    if (values.length) result.set(part.key, values)
  }
  return result
}
