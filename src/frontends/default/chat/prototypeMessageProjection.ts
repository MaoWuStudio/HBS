// SPDX-License-Identifier: MPL-2.0
import { readVoiceDelegatedTurnMetadata } from '@shared/contracts/voiceRouting'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { unchangedMessagePrefix } from '@shared/chat/messageArrayUpdate'
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import {
  DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  readLiveVoiceCallTurnMetadata,
  type LiveVoiceTranscriptMode,
} from '@shared/contracts/modalityRouting'
import type { WebSource } from '@shared/runtime/readback/webSources'
import {
  groupChatMessagesForDisplay,
  isSupersededReplyMember,
  replaceReplyTail,
  type ChatDisplayBlock,
  type LiveVoiceCallTurnEntry,
} from '@/features/chat/activity/chatReplyTimeline'
import { buildChatRenderParts, isInlineTraceSystemMessage } from '@/features/chat/activity/chatRenderParts'
import { collectMessageReferenceWorkspaces } from '@/features/chat/attachments/chatReferenceWorkspace'
import { collectTurnArtifactDeliveries, collectTurnDeliveredArtifacts, projectGeneratedDeliveries, type TurnArtifactDelivery } from '@/features/chat/attachments/artifactDeliveryPresentation'
import { collectTurnEditedFiles, type ChatEditedFile } from '@/features/chat/attachments/editedFilesProjection'
import { collectTurnUiArtifactDeliveries, type TurnUiArtifactDelivery } from '@/features/chat/attachments/uiArtifactDeliveryPresentation'
import { collectTurnWebSources } from '@/features/chat/attachments/webSourcesProjection'

export interface PrototypeMessageBlock {
  readonly id: string
  readonly block: ChatDisplayBlock
  readonly messageIds: readonly string[]
  readonly last: ChatMessage
  readonly bound: ReadonlyMap<string, string | undefined>
  readonly artifacts: readonly ChatDeliveredArtifact[]
  readonly deliveries: readonly TurnArtifactDelivery[]
  readonly uiDeliveries?: readonly TurnUiArtifactDelivery[]
  readonly editedFiles?: readonly ChatEditedFile[]
  readonly sources: readonly WebSource[]
  readonly summary: string
}

interface TurnProjection {
  readonly messages: readonly ChatMessage[]
  readonly boundaries: readonly boolean[]
  readonly blocks: readonly PrototypeMessageBlock[]
  readonly summaryFromTail?: boolean
  readonly toolArtifacts?: {
    readonly byMessage: ReturnType<typeof collectTurnDeliveredArtifacts>
    readonly deliveries: ReturnType<typeof collectTurnArtifactDeliveries>
  }
}

export interface PrototypeMessageProjection {
  readonly turns: ReadonlyMap<string, TurnProjection>
  readonly blocks: readonly PrototypeMessageBlock[]
  readonly blockByMessageId: ReadonlyMap<string, number>
}

const EMPTY_ARTIFACTS: readonly ChatDeliveredArtifact[] = []
const EMPTY_DELIVERIES: readonly TurnArtifactDelivery[] = []
const EMPTY_UI_DELIVERIES: readonly TurnUiArtifactDelivery[] = []
const EMPTY_EDITED_FILES: readonly ChatEditedFile[] = []
const EMPTY_SOURCES: readonly WebSource[] = []

interface ExtractedVoiceTurn {
  readonly callId: string
  readonly callStartedAt: number
  readonly channelBadge?: string | undefined
  readonly entry: LiveVoiceCallTurnEntry
  readonly visibleMessages: readonly ChatMessage[]
  readonly endsWithBoundary: boolean
}

function isHiddenVoiceDelegatedUser(message: ChatMessage) {
  return message.role === 'user' && Boolean(readVoiceDelegatedTurnMetadata(message.meta))
}

function displayMembers(message: ChatMessage): ChatMessage[] {
  if (isInlineTraceSystemMessage(message) || isHiddenVoiceDelegatedUser(message)) return []
  const delegated = message.role === 'assistant' && readVoiceDelegatedTurnMetadata(message.meta)
  if (!delegated || delegated.deliverToChat) return [message]
  const stripped = { ...message, content: '',
    ...(message.segments && { segments: message.segments.filter(segment => segment.type !== 'text') }) }
  if (message.toolCalls?.length || message.meta?.providerWebCitations || buildChatRenderParts(stripped).some(
    part => part.type === 'activity-timeline' ? part.items.some(item => item.type !== 'thinking')
      : part.type !== 'text' && part.type !== 'thinking')) return [stripped]
  return []
}

function tryExtractCasualVoiceTurn(turn: TurnProjection): ExtractedVoiceTurn | null {
  if (turn.blocks.length === 0) return null
  if (
    turn.blocks.some(
      (b) =>
        b.block.kind === 'system'
        || b.artifacts.length > 0
        || b.deliveries.length > 0
        || (b.uiDeliveries?.length ?? 0) > 0
        || b.sources.length > 0,
    )
  ) {
    return null
  }
  const visible = turn.messages.filter(m => !isInlineTraceSystemMessage(m) && !isHiddenVoiceDelegatedUser(m))
  if (visible.length === 0) return null

  let sharedCallId: string | null = null
  let turnIndex: number | null = null
  let callStartedAt: number | undefined
  let channelBadge: string | undefined
  let syntheticUserPlaceholder = false
  let syntheticAssistantPlaceholder = false

  for (const msg of visible) {
    if (msg.toolCalls && msg.toolCalls.length > 0) return null
    if (msg.attachments && msg.attachments.length > 0) return null
    const meta = readLiveVoiceCallTurnMetadata(msg.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY])
    if (!meta) return null
    if (sharedCallId === null) {
      sharedCallId = meta.callId
      turnIndex = meta.turnIndex
      callStartedAt = meta.callStartedAt
      channelBadge = meta.channelBadge
    } else if (meta.callId !== sharedCallId) {
      return null
    }
    if (meta.syntheticUserPlaceholder) syntheticUserPlaceholder = true
    if (meta.syntheticAssistantPlaceholder) syntheticAssistantPlaceholder = true
  }

  // Do not coalesce if an internal boundary splits inside this turn before its final message
  for (let i = 0; i < turn.boundaries.length - 1; i += 1) {
    if (turn.boundaries[i]) return null
  }

  const userMessage = syntheticUserPlaceholder ? undefined : visible.find((m) => m.role === 'user')
  const assistantMessages = syntheticAssistantPlaceholder
    ? []
    : visible.filter((m) => m.role === 'assistant')
  if (!userMessage && assistantMessages.length === 0) return null

  return {
    callId: sharedCallId!,
    callStartedAt: callStartedAt ?? visible[0]!.timestamp,
    ...(channelBadge ? { channelBadge } : {}),
    entry: {
      turnIndex: turnIndex ?? 0,
      ...(userMessage ? { userMessage } : {}),
      assistantMessages,
    },
    visibleMessages: visible,
    endsWithBoundary: Boolean(turn.boundaries[turn.boundaries.length - 1]),
  }
}

export interface ProjectPrototypeMessagesOptions {
  readonly voiceTranscriptMode?: LiveVoiceTranscriptMode | undefined
  readonly activeVoiceCallId?: string | null | undefined
  /** Immutable external inputs to breakAfter. Unversioned callbacks retain full boundary checks. */
  readonly boundaryAnchors?: ReadonlySet<string>
}

interface ProjectionFrame {
  messages: readonly ChatMessage[]
  tailTurnKey: string
  tailTurn: TurnProjection
  completeTurns: ReadonlyMap<string, TurnProjection>
  breakAfter: (message: ChatMessage) => boolean
  boundaryAnchors: ReadonlySet<string>
  voiceTranscriptMode: LiveVoiceTranscriptMode
  activeVoiceCallId: string | null
}

const frames = new WeakMap<PrototypeMessageProjection, ProjectionFrame>()

function sameActivitySegments(before: ChatMessage['segments'], after: ChatMessage['segments']): boolean {
  if (before === after) return true
  const left = before ?? [], right = after ?? []
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const previous = left[i], next = right[i]
    if (previous === next) continue
    if (previous && previous.type !== 'text' && previous.type !== 'thinking') return false
    if (next && next.type !== 'text' && next.type !== 'thinking') return false
  }
  return true
}

function onlyStreamTextChanged(before: ChatMessage, after: ChatMessage): boolean {
  if (before.role !== 'assistant' || before.isComplete !== false || before === after
    || before.meta?.providerWebCitations || before.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY]) return false
  const same = (key: string) => key === 'content' || key === 'thinking' || key === 'segments'
    || before[key as keyof ChatMessage] === after[key as keyof ChatMessage]
  // A newly visible answer can change which earlier retry owns the visible reply and its sources.
  return typeof before.content === 'string' && typeof after.content === 'string'
    && /\S/u.test(before.content) === /\S/u.test(after.content)
    && /\S/u.test(before.thinking ?? '') === /\S/u.test(after.thinking ?? '')
    && Object.keys(before).every(same) && Object.keys(after).every(same)
    && sameActivitySegments(before.segments, after.segments)
}

function projectStreamingTail(previous: PrototypeMessageProjection, frame: ProjectionFrame, messages: readonly ChatMessage[]) {
  const before = frame.messages.at(-1), tail = messages.at(-1)
  if (!before || !tail || messages.length < 2 || messages.length !== frame.messages.length
    || unchangedMessagePrefix(frame.messages, messages) < messages.length - 1
    || !onlyStreamTextChanged(before, tail)) return
  const turn = frame.tailTurn
  const reply = previous.blocks.at(-1)
  if (!turn?.toolArtifacts || turn.messages.at(-1) !== before || turn.blocks.at(-1)?.last !== before
    || reply?.block.kind !== 'reply' || reply.block.members.at(-1) !== before) return
  let boundary: boolean
  try { boundary = frame.breakAfter(tail) } catch { return }
  if (boundary !== turn.boundaries.at(-1)) return

  const updatedReply = { ...reply, last: tail, block: { kind: 'reply' as const, members: replaceReplyTail(reply.block.members, tail) } }
  const blocks = previous.blocks.slice()
  blocks[blocks.length - 1] = updatedReply
  const turnBlocks = turn.blocks.slice()
  turnBlocks[turnBlocks.length - 1] = updatedReply
  const user = turnBlocks[0]
  if (user?.block.kind === 'user' && turn.summaryFromTail && user.summary !== tail.content) {
    const updatedUser = { ...user, summary: tail.content }
    turnBlocks[0] = updatedUser
    const index = previous.blockByMessageId.get(user.block.message.id)
    if (index !== undefined) {
      if (blocks[index]?.block.kind !== 'user' || blocks[index]?.last !== user.last) return
      blocks[index] = updatedUser
    }
  }
  const turnMessages = turn.messages.slice()
  turnMessages[turnMessages.length - 1] = tail
  const updatedTurn = { ...turn, messages: turnMessages, blocks: turnBlocks }
  // Rendering consumes blocks and their positions. Materialize the full lookup only if requested.
  const { completeTurns, tailTurnKey } = frame
  let turns: ReadonlyMap<string, TurnProjection> | undefined
  const projection = {
    blocks, blockByMessageId: previous.blockByMessageId,
    get turns() { return turns ??= new Map(completeTurns).set(tailTurnKey, updatedTurn) },
  }
  frames.set(projection, { ...frame, messages, tailTurn: updatedTurn })
  return projection
}

function sameBlockMembers(left: ChatDisplayBlock, right: ChatDisplayBlock): boolean {
  if (left.kind === 'reply' && right.kind === 'reply') {
    return left.members.length === right.members.length && left.members.every((row, i) => row === right.members[i])
  }
  if (left.kind === 'voice-call' && right.kind === 'voice-call') {
    return left.callId === right.callId && left.callStartedAt === right.callStartedAt && left.channelBadge === right.channelBadge
      && left.messages.length === right.messages.length && left.messages.every((row, i) => row === right.messages[i])
      && sameRenderedValue(left.turns, right.turns)
  }
  return left.kind === right.kind && 'message' in left && 'message' in right && left.message === right.message
}

// Render projections are arrays and plain records built from immutable messages.
export function sameRenderedValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key)
    && sameRenderedValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]))
}

/** Keep settled turns' presentation objects stable when only the live tail changes. */
export function projectPrototypeMessages(
  messages: readonly ChatMessage[],
  breakAfter: (message: ChatMessage) => boolean,
  previous?: PrototypeMessageProjection,
  options?: ProjectPrototypeMessagesOptions,
): PrototypeMessageProjection {
  const voiceTranscriptMode = options?.voiceTranscriptMode ?? DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE
  const activeVoiceCallId = options?.activeVoiceCallId?.trim() || null
  const frame = previous && frames.get(previous)
  if (previous && frame && frame.boundaryAnchors === options?.boundaryAnchors && frame.breakAfter === breakAfter
    && frame.voiceTranscriptMode === voiceTranscriptMode && frame.activeVoiceCallId === activeVoiceCallId) {
    const projected = projectStreamingTail(previous, frame, messages)
    if (projected) return projected
  }
  const turns = new Map<string, TurnProjection>()
  const orderedTurns: TurnProjection[] = []
  const blocks: PrototypeMessageBlock[] = []
  const blockByMessageId = new Map<string, number>()
  let start = 0
  let tailTurnKey = ''
  const safeBreakAfter = (message: ChatMessage): boolean => {
    try {
      return breakAfter(message)
    } catch {
      return false
    }
  }
  const buildFallbackTurn = (members: readonly ChatMessage[], boundaries: readonly boolean[]): TurnProjection => {
    const bound = new Map<string, string | undefined>()
    const fallbackBlocks: PrototypeMessageBlock[] = members
      .filter((member) => Boolean(member && typeof member === 'object'))
      .map((rawMember, idx) => {
        const safeContent = typeof rawMember.content === 'string' ? rawMember.content : ''
        const safeId = typeof rawMember.id === 'string' && rawMember.id ? rawMember.id : `corrupt-message-${start + idx}`
        const safeRole: ChatMessage['role'] =
          rawMember.role === 'user' || rawMember.role === 'assistant' || rawMember.role === 'system'
            ? rawMember.role
            : 'assistant'
        const safeTimestamp = typeof rawMember.timestamp === 'number' && Number.isFinite(rawMember.timestamp)
          ? rawMember.timestamp
          : 0
        const safeMessage: ChatMessage = {
          id: safeId,
          role: safeRole,
          content: safeContent,
          timestamp: safeTimestamp,
          ...(typeof rawMember.isComplete === 'boolean' ? { isComplete: rawMember.isComplete } : {}),
        }
        const displayBlock: ChatDisplayBlock = safeRole === 'assistant'
          ? { kind: 'reply', members: [safeMessage] }
          : safeRole === 'system'
            ? { kind: 'system', message: safeMessage }
            : { kind: 'user', message: safeMessage }
        return {
          id: safeId,
          block: displayBlock,
          messageIds: [safeId],
          last: safeMessage,
          bound,
          artifacts: EMPTY_ARTIFACTS,
          deliveries: EMPTY_DELIVERIES,
          uiDeliveries: EMPTY_UI_DELIVERIES,
          editedFiles: EMPTY_EDITED_FILES,
          sources: EMPTY_SOURCES,
          summary: '',
        }
      })
    return { messages: members, boundaries, blocks: fallbackBlocks }
  }
  const appendTurn = (end: number) => {
    if (start === end) return
    const firstMsg = messages[start]
    const key = typeof firstMsg?.id === 'string' && firstMsg.id ? firstMsg.id : `turn-${start}`
    tailTurnKey = key
    const cached = previous?.turns.get(key)
    let turn: TurnProjection
    if (cached && cached.messages.length === end - start && cached.messages.every((message, index) => (
      message === messages[start + index] && cached.boundaries[index] === safeBreakAfter(message)
    ))) {
      turn = cached
    } else {
      const members = messages.slice(start, end)
      const boundaries = members.map(safeBreakAfter)
      try {
        const visible = members.flatMap(displayMembers)
        const boundaryById = new Set(members.filter((_, index) => boundaries[index]).map(message => message.id))
        const grouped = groupChatMessagesForDisplay(visible, message => boundaryById.has(message.id))
        const activeVisibleIds = new Set(grouped.flatMap(block => block.kind === 'reply'
          ? block.members.filter((_, index) => !isSupersededReplyMember(block.members, index)).map(message => message.id)
          : [block.message.id]))
        const bound = collectMessageReferenceWorkspaces(members)
        const sameToolCalls = cached?.toolArtifacts && members.length === cached.messages.length &&
          members.every((member, index) => {
            const before = cached.messages[index]!
            return before === member || (before.role === member.role && before.id === member.id && before.toolCalls === member.toolCalls)
          })
        const toolArtifacts = sameToolCalls ? cached.toolArtifacts! : {
          byMessage: collectTurnDeliveredArtifacts(members), deliveries: collectTurnArtifactDeliveries(members),
        }
        const { byMessage: artifacts, deliveries } = toolArtifacts
        const uiDeliveries = collectTurnUiArtifactDeliveries(members)
        const editedFiles = collectTurnEditedFiles(members, activeVisibleIds, { includeDiffSnapshots: true })
        const sources = collectTurnWebSources(members, activeVisibleIds)
        const summaryOwner = visible.find(message => message.role === 'assistant' && activeVisibleIds.has(message.id) && typeof message.content === 'string' && message.content.trim())
          ?? visible.find(message => message.role === 'assistant' && typeof message.content === 'string' && message.content.trim())
        const summary = summaryOwner?.content ?? ''
        turn = { messages: members, boundaries, toolArtifacts, summaryFromTail: summaryOwner === members.at(-1), blocks: grouped.map((block, index) => {
          const entries = block.kind === 'reply' ? block.members : [block.message]
          const activeEntries = block.kind === 'reply'
            ? entries.filter((_, index) => !isSupersededReplyMember(entries, index))
            : entries
          const activeIds = new Set(activeEntries.map(message => message.id))
          const ids = new Set(entries.map(message => message.id))
          // A live assistant bubble becomes several persisted samples. Its preceding user,
          // system message or explicit reply boundary still identifies the same display row.
          const preceding = grouped[index - 1]
          const precedingId = preceding?.kind === 'reply' ? preceding.members.at(-1)?.id : preceding?.message.id
          const id = block.kind === 'reply' && precedingId ? JSON.stringify(['reply-after', precedingId]) : entries[0].id
          return { id, block, messageIds: [...ids], last: entries[entries.length - 1], bound,
            artifacts: block.kind === 'reply' ? activeEntries.flatMap(message => artifacts.get(message.id) ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS,
            deliveries: block.kind === 'reply' ? projectGeneratedDeliveries(deliveries.filter(delivery => activeIds.has(delivery.messageId))) : EMPTY_DELIVERIES,
            uiDeliveries: block.kind === 'reply' ? uiDeliveries.filter(delivery => activeIds.has(delivery.messageId)) : EMPTY_UI_DELIVERIES,
            editedFiles: block.kind === 'reply' ? activeEntries.flatMap(message => editedFiles.get(message.id) ?? EMPTY_EDITED_FILES) : EMPTY_EDITED_FILES,
            sources: block.kind === 'reply' ? activeEntries.flatMap(message => sources.get(message.id) ?? EMPTY_SOURCES) : EMPTY_SOURCES,
            summary: block.kind === 'user' ? summary : '',
          }
        }) }
      } catch {
        turn = buildFallbackTurn(members.filter(message => {
          const delegated = message && readVoiceDelegatedTurnMetadata(message.meta)
          return !delegated || message.role === 'assistant' && delegated.deliverToChat
        }), boundaries)
      }
    }
    turns.set(key, turn)
    orderedTurns.push(turn)
    start = end
  }
  for (let index = 1; index < messages.length; index++) {
    const message = messages[index]
    if (!message || isHiddenVoiceDelegatedUser(message)) continue
    const followingCall = message.role === 'assistant' && readVoiceDelegatedTurnMetadata(message.meta)
      && messages[start]?.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY]
    if (message.role === 'user' || followingCall) appendTurn(index)
  }
  appendTurn(messages.length)

  const pushBlock = (block: PrototypeMessageBlock) => {
    const previousIndex = previous?.blockByMessageId.get(block.messageIds[0]!)
    const cached = previousIndex === undefined ? undefined : previous?.blocks[previousIndex]
    if (cached && cached !== block && cached.id === block.id && block.block.kind === 'reply' && cached.last !== block.last) {
      // Filtering the same deliveries by active member IDs produces a new array.
      // Preserve its identity for image ownership and placement on text-only frames.
      if (cached.deliveries.length === block.deliveries.length && block.deliveries.every((item, index) => item === cached.deliveries[index])) {
        block = { ...block, deliveries: cached.deliveries }
      }
    }
    if (cached && cached !== block && cached.id === block.id && cached.last === block.last && cached.summary === block.summary
      && cached.block.kind === block.block.kind && cached.messageIds.length === block.messageIds.length
      && cached.messageIds.every((id, index) => id === block.messageIds[index]) && sameBlockMembers(cached.block, block.block)
      && cached.bound.size === block.bound.size && [...block.bound].every(([id, path]) => cached.bound.has(id) && cached.bound.get(id) === path)
      && sameRenderedValue(cached.artifacts, block.artifacts) && sameRenderedValue(cached.deliveries, block.deliveries)
      && sameRenderedValue(cached.uiDeliveries, block.uiDeliveries) && sameRenderedValue(cached.editedFiles, block.editedFiles)
      && sameRenderedValue(cached.sources, block.sources)) block = cached
    const index = blocks.length
    blocks.push(block)
    for (const id of block.messageIds) blockByMessageId.set(id, index)
  }

  const safeExtractVoiceTurn = (turn: TurnProjection): ExtractedVoiceTurn | null => {
    try {
      return tryExtractCasualVoiceTurn(turn)
    } catch {
      return null
    }
  }

  if (voiceTranscriptMode === 'card') {
    const extractedByTurn = orderedTurns.map((turn) => safeExtractVoiceTurn(turn))

    // Partition orderedTurns into uninterrupted segments separated by context-reset / goal boundaries
    let segStart = 0
    const flushSegment = (segEnd: number) => {
      // Within one segment, merge all spoken turns of the same callId into one card placed at that call's final turn (call completion point)
      const lastTurnIndexByCall = new Map<string, number>()
      const turnsByCall = new Map<string, number[]>()
      for (let i = segStart; i < segEnd; i += 1) {
        const v = extractedByTurn[i]
        if (!v) continue
        if (activeVoiceCallId && v.callId === activeVoiceCallId) continue
        lastTurnIndexByCall.set(v.callId, i)
        const list = turnsByCall.get(v.callId)
        if (list) list.push(i)
        else turnsByCall.set(v.callId, [i])
      }

      for (let i = segStart; i < segEnd; i += 1) {
        const v = extractedByTurn[i]
        if (!v) {
          for (const block of orderedTurns[i]!.blocks) pushBlock(block)
          continue
        }
        if (activeVoiceCallId && v.callId === activeVoiceCallId) {
          continue
        }
        if (lastTurnIndexByCall.get(v.callId) !== i) {
          continue
        }
        const memberTurnIndexes = turnsByCall.get(v.callId) ?? [i]
        const mergedMessages: ChatMessage[] = []
        const mergedEntries: LiveVoiceCallTurnEntry[] = []
        const mergedBound = new Map<string, string | undefined>()
        let callStartedAt = v.callStartedAt
        let channelBadge: string | undefined

        for (const tIdx of memberTurnIndexes) {
          const item = extractedByTurn[tIdx]!
          mergedMessages.push(...item.visibleMessages)
          mergedEntries.push(item.entry)
          for (const b of orderedTurns[tIdx]!.blocks) {
            for (const [k, val] of b.bound) mergedBound.set(k, val)
          }
          if (item.callStartedAt < callStartedAt) {
            callStartedAt = item.callStartedAt
          }
          if (!channelBadge && item.channelBadge) {
            channelBadge = item.channelBadge
          }
        }

        mergedEntries.sort((a, b) => a.turnIndex - b.turnIndex)
        const uniqueIds = [...new Set(mergedMessages.map((m) => m.id))]
        const firstMsg = mergedMessages[0]!
        const lastMsg = mergedMessages[mergedMessages.length - 1]!
        const summary =
          mergedEntries
            .find((e) => e.assistantMessages.some((m) => m.content.trim()))
            ?.assistantMessages.find((m) => m.content.trim())?.content
          ?? mergedEntries.find((e) => e.userMessage?.content.trim())?.userMessage?.content
          ?? ''

        pushBlock({
          id: `voice-call:${v.callId}:${firstMsg.id}`,
          block: {
            kind: 'voice-call',
            callId: v.callId,
            callStartedAt,
            ...(channelBadge ? { channelBadge } : {}),
            messages: mergedMessages,
            turns: mergedEntries,
          },
          messageIds: uniqueIds,
          last: lastMsg,
          bound: mergedBound,
          artifacts: EMPTY_ARTIFACTS,
          deliveries: EMPTY_DELIVERIES,
          sources: EMPTY_SOURCES,
          summary,
        })
      }
    }

    for (let i = 0; i < orderedTurns.length; i += 1) {
      const hasBoundary = orderedTurns[i]!.boundaries.some(Boolean)
      if (hasBoundary) {
        flushSegment(i + 1)
        segStart = i + 1
      }
    }
    if (segStart < orderedTurns.length) {
      flushSegment(orderedTurns.length)
    }
  } else {
    for (const turn of orderedTurns) {
      const voiceTurn = activeVoiceCallId ? safeExtractVoiceTurn(turn) : null
      if (voiceTurn && voiceTurn.callId === activeVoiceCallId) continue
      for (const block of turn.blocks) {
        if (block.block.kind === 'user') {
          const meta = readLiveVoiceCallTurnMetadata(
            block.block.message.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY],
          )
          if (meta?.syntheticUserPlaceholder) continue
        } else if (block.block.kind === 'reply') {
          const allSynthetic = block.block.members.every((m) =>
            Boolean(
              readLiveVoiceCallTurnMetadata(m.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY])
                ?.syntheticAssistantPlaceholder,
            ),
          )
          if (allSynthetic) continue
        }
        pushBlock(block)
      }
    }
  }

  const sameMapping = previous?.blockByMessageId.size === blockByMessageId.size
    && [...blockByMessageId].every(([id, index]) => previous.blockByMessageId.get(id) === index)
  const projection = { turns, blocks, blockByMessageId: sameMapping ? previous.blockByMessageId : blockByMessageId }
  const tailTurn = turns.get(tailTurnKey)
  if (options?.boundaryAnchors && tailTurn) frames.set(projection, {
    messages, tailTurnKey, tailTurn, completeTurns: turns, breakAfter, boundaryAnchors: options.boundaryAnchors, activeVoiceCallId, voiceTranscriptMode,
  })
  return projection
}
