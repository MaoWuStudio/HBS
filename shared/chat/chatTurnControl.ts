// SPDX-License-Identifier: MPL-2.0
import type { RendererChatSendRequest } from './chatTurnCommand'
import type { ChatUserTurnDraft } from './chatUserTurnDraft'
import type { ChatSessionHistoryCommitEvent } from './chatSessionHistoryCommit'

export const CHAT_TURN_CONTROL_CHANNEL = 'chat:turn-control'
export const CHAT_TURN_CONTROL_CHANGED_CHANNEL = 'chat:turn-control-changed'
export const CHAT_STEERING_ACCEPTED_CHANNEL = 'chat:steering-accepted'
export interface ChatSteeringAcceptedEvent {
  readonly sessionId: string
  readonly assistantMessageId: string
  readonly inputMessageId: string
  readonly history: ChatSessionHistoryCommitEvent
}
export type ChatRunningSendMode = 'queue' | 'steer'
export type ChatQueuePauseReason = 'user_stopped' | 'user_paused' | 'restarted' | 'send_failed' | 'session_changed'

export type ChatGoalStatus = 'running' | 'waiting' | 'paused' | 'achieved' | 'ended'
export type ChatGoalWaitReason = 'user_stopped' | 'restarted' | 'turn_failed' | 'session_changed' | 'model_blocked' | 'approval' | 'question' | 'empty_response' | 'children'
export interface ChatGoal {
  readonly id: string
  readonly sessionId: string
  readonly text: string
  readonly sourceMessageId: string
  readonly status: ChatGoalStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly intentRevision: number
  readonly completionCriteria?: string
  readonly progress?: string
  /** Time of a model checkpoint, independent of goal edits and usage accounting. */
  readonly progressAt?: number
  readonly result?: string
  readonly waitReason?: ChatGoalWaitReason
  /** Sum of reported usage only; null means no count has been reported. */
  readonly knownTokens: number | null
  readonly usageIncomplete: boolean
  readonly elapsedMs: number
  readonly durationIncomplete: boolean
  readonly runningSince?: number
  readonly workCount: number
  readonly activeWorkCount: number
  readonly anchorMessageId?: string
  readonly dismissed: boolean
}

type QueuedChatSend = RendererChatSendRequest & { readonly userTurn: ChatUserTurnDraft; readonly commandAction?: 'compact' }

/** Steering reuses the active model and tools and cannot apply a new turn's options. */
export function requiresSeparateChatTurn(send: QueuedChatSend): boolean {
  return send.commandAction === 'compact' || send.astra !== undefined || send.mcpRequest !== undefined
}

export type ChatGoalCreateRequest = {
  readonly type: 'goal_create'
  readonly sessionId: string
  readonly goalId: string
  readonly completionCriteria?: string
} & (
  | { readonly send: RendererChatSendRequest & { readonly userTurn: ChatUserTurnDraft }; readonly sourceMessageId?: never; readonly editId?: string }
  | { readonly sourceMessageId: string; readonly send?: never; readonly editId?: never }
)

export type ChatGoalActionRequest = {
  readonly type: 'goal_action'
  readonly sessionId: string
  readonly goalId: string
  readonly action: 'pause' | 'resume' | 'end' | 'achieved' | 'dismiss'
  readonly expectedIntentRevision?: number
}

/** User intent only. Host re-admits route, content and permissions at dispatch. */
export interface ChatQueuedMessage {
  readonly id: string
  readonly mode: ChatRunningSendMode
  readonly status: 'queued' | 'receiving' | 'editing'
  /** Host admitted an idle submission for immediate startup, not a waiting row. */
  readonly delivery?: 'immediate'
  /** Set by Main when the scheduler delivers to this queue. No authority is derived from it. */
  readonly scheduledDelivery?: true
  /** Set by Main when a live voice call delegates a hidden turn into the active chat queue. */
  readonly voiceDelegated?: true
  readonly createdAt: number
  readonly send: QueuedChatSend
  readonly force?: boolean
  /** The unsent composer contents displaced by an explicit return-to-editor. */
  readonly savedDraft?: ChatUserTurnDraft
  /**
   * Edit-and-send of the latest user message: Host archives that turn right
   * before this item is dispatched, and restores it if the item is never admitted.
   */
  readonly replaces?: string
}

/** Voice-delegated turns stay hidden in the main chat transcript and composer queue bar. */
export function isVoiceDelegatedQueuedMessage(
  item: Pick<ChatQueuedMessage, 'id' | 'send' | 'voiceDelegated'>,
): boolean {
  return item.voiceDelegated === true
    || (item.id.startsWith('voice-delegate-') && item.send.userTurn.messageId.startsWith('voice-user-'))
}

export interface ChatTurnControlSnapshot {
  readonly waitingForTools?: readonly string[]
  readonly steering?: Readonly<{ inputIds: readonly string[]; status: 'accepted' | 'applied' | 'failed' | 'unknown'; message?: string }>
  readonly version: 1
  readonly sessionId: string
  readonly revision: number
  readonly queue: readonly ChatQueuedMessage[]
  readonly isolatedQueue?: readonly Readonly<{ id: string; content: string; reason: 'storage' | 'send' | 'draft' }>[]
  readonly pausedReason: ChatQueuePauseReason | null
  readonly active: boolean
  readonly defaultMode: ChatRunningSendMode
  readonly goal?: ChatGoal | null
  readonly goalHistory?: readonly ChatGoal[]
  readonly goalsUnavailable?: boolean
}

/** Main-to-preload event. Repeated immutable image bytes may refer to the preceding broadcast. */
export interface ChatTurnControlChange extends ChatTurnControlSnapshot {
  readonly reusedImageContents?: readonly string[]
}

export type ChatTurnControlRequest =
  | ChatGoalCreateRequest
  | ChatGoalActionRequest
  | { readonly type: 'read'; readonly sessionId: string }
  | { readonly type: 'preferences'; readonly defaultMode?: ChatRunningSendMode }
  | { readonly type: 'enqueue'; readonly sessionId: string; readonly mode: ChatRunningSendMode;
      readonly send: QueuedChatSend; readonly editId?: string; readonly replaces?: string }
  | { readonly type: 'resume' | 'pause'; readonly sessionId: string; readonly expectedRevision: number }
  | { readonly type: 'cancel' | 'steer' | 'queue' | 'send_now' | 'begin_edit'; readonly sessionId: string;
      readonly itemId: string; readonly expectedRevision: number; readonly savedDraft?: ChatUserTurnDraft }

export type ChatTurnControlResult =
  | { readonly ok: true; readonly snapshot?: ChatTurnControlSnapshot; readonly defaultMode?: ChatRunningSendMode }
  | { readonly ok: false; readonly error: string; readonly imageAttachmentIndex?: number }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Object.values(Object.getOwnPropertyDescriptors(value)).every(entry => 'value' in entry)
}
export function isChatRunningSendMode(value: unknown): value is ChatRunningSendMode {
  return value === 'queue' || value === 'steer'
}

/** Envelope only; Host owns validation of userTurn, captured context and route. */
export function parseChatTurnControlRequest(value: unknown): ChatTurnControlRequest | null {
  if (!record(value) || typeof value.type !== 'string') return null
  if (value.type === 'preferences') {
    if (value.defaultMode !== undefined && value.defaultMode !== null && !isChatRunningSendMode(value.defaultMode)) return null
    return {
      type: 'preferences',
      ...(isChatRunningSendMode(value.defaultMode) ? { defaultMode: value.defaultMode } : {}),
    }
  }
  if (typeof value.sessionId !== 'string' || !value.sessionId.trim()) return null
  if (value.type === 'read') return { type: 'read', sessionId: value.sessionId }
  const nonnegativeInteger = (number: unknown) => Number.isSafeInteger(number) && Number(number) >= 0
  if (value.type === 'goal_create') {
    const completionCriteria = value.completionCriteria === null ? undefined : value.completionCriteria
    const editId = value.editId === null ? undefined : value.editId
    const sourceMessageId = value.sourceMessageId === null ? undefined : value.sourceMessageId
    const send = value.send === null ? undefined : value.send
    if (typeof value.goalId !== 'string' || !value.goalId.trim()
        || completionCriteria !== undefined && typeof completionCriteria !== 'string'
        || editId !== undefined && (typeof editId !== 'string' || !editId.trim())) return null
    const fromSend = record(send) && send.commandAction === undefined && record(send.userTurn) && send.sessionId === value.sessionId
      && typeof send.requestId === 'string' && !!send.requestId.trim() && sourceMessageId === undefined
    const fromMessage = typeof sourceMessageId === 'string' && !!sourceMessageId.trim() && send === undefined && editId === undefined
    if (!fromSend && !fromMessage) return null
    const base = {
      type: 'goal_create' as const,
      sessionId: value.sessionId,
      goalId: value.goalId,
      ...(typeof completionCriteria === 'string' ? { completionCriteria } : {}),
    }
    return fromSend
      ? {
          ...base,
          send: send as unknown as Extract<ChatGoalCreateRequest, { send: unknown }>['send'],
          ...(typeof editId === 'string' ? { editId } : {}),
        }
      : {
          ...base,
          sourceMessageId: sourceMessageId as string,
        }
  }
  if (value.type === 'goal_action') {
    const expectedIntentRevision = value.expectedIntentRevision === null ? undefined : value.expectedIntentRevision
    if (typeof value.goalId !== 'string' || !value.goalId.trim()
        || !['pause', 'resume', 'end', 'achieved', 'dismiss'].includes(String(value.action))
        || expectedIntentRevision !== undefined && !nonnegativeInteger(expectedIntentRevision)) return null
    return {
      type: 'goal_action',
      sessionId: value.sessionId,
      goalId: value.goalId,
      action: value.action as ChatGoalActionRequest['action'],
      ...(typeof expectedIntentRevision === 'number' ? { expectedIntentRevision } : {}),
    }
  }
  if (value.type === 'enqueue') {
    const editId = value.editId === null ? undefined : value.editId
    const replaces = value.replaces === null ? undefined : value.replaces
    if (!isChatRunningSendMode(value.mode) || !record(value.send) || !record(value.send.userTurn)
      || value.send.sessionId !== value.sessionId || typeof value.send.requestId !== 'string' || !value.send.requestId.trim()
      || (editId !== undefined && (typeof editId !== 'string' || !editId.trim()))
      || (replaces !== undefined && (typeof replaces !== 'string' || !replaces.trim()))) return null
    return {
      type: 'enqueue',
      sessionId: value.sessionId,
      mode: value.mode,
      send: value.send as unknown as Extract<ChatTurnControlRequest, { type: 'enqueue' }>['send'],
      ...(typeof editId === 'string' ? { editId } : {}),
      ...(typeof replaces === 'string' ? { replaces } : {}),
    }
  }
  if (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) return null
  if (value.type === 'resume' || value.type === 'pause') {
    return {
      type: value.type,
      sessionId: value.sessionId,
      expectedRevision: Number(value.expectedRevision),
    }
  }
  const savedDraft = value.savedDraft === null ? undefined : value.savedDraft
  if (!['cancel', 'steer', 'queue', 'send_now', 'begin_edit'].includes(value.type)
      || typeof value.itemId !== 'string' || !value.itemId.trim()
      || (value.type !== 'begin_edit' && savedDraft !== undefined)
      || (savedDraft !== undefined && !record(savedDraft))) return null
  return {
    type: value.type as 'cancel' | 'steer' | 'queue' | 'send_now' | 'begin_edit',
    sessionId: value.sessionId,
    itemId: value.itemId,
    expectedRevision: Number(value.expectedRevision),
    ...(value.type === 'begin_edit' && savedDraft ? { savedDraft: savedDraft as unknown as ChatUserTurnDraft } : {}),
  }
}
