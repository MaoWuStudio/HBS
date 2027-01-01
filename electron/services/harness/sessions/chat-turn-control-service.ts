// SPDX-License-Identifier: MPL-2.0
import { livePerception } from '../../voice/live-perception-coordinator'
import type { SessionRegexRuntime } from '../regex/session-regex-runtime'
import type { ContextCompactionCommandResult } from '@shared/chat/contextCompactionCommand'
import { createHash } from 'node:crypto'
import { prepareAgentHookSteering } from '../hooks/agent-hook-turn'
import type { HarnessEvent, HarnessSteeringBoundary, HarnessSteeringInput } from '@hongbaoshu/harness-core'
import { requiresSeparateChatTurn } from '@shared/chat/chatTurnControl'
import type {
  ChatQueuedMessage, ChatQueuePauseReason, ChatTurnControlChange, ChatTurnControlRequest, ChatTurnControlSnapshot,
} from '@shared/chat/chatTurnControl'
import type { RendererChatCommandResult } from '@shared/chat/chatTurnCommand'
import type { ChatUserTurnDraft } from '@shared/chat/chatUserTurnDraft'
import { ChatTurnControlStore, type ChatTurnControlDocument } from '../../persistence/database/chat-turn-control-store'
import { currentChatGoalController } from './chat-goal-controller'
import { currentAgentTaskService } from '../agents/agent-task-service'
import { diagnosticKey } from '../runtime-events/diagnostic-events'
import { recordDiagnostic } from '../runtime-events/diagnostic-journal'

type QueuedSend = ChatQueuedMessage['send']
function recordQueueState(sessionId: string, item: ChatQueuedMessage,
  state: 'queued' | 'preparing' | 'prepared' | 'cancelled' | 'requeued' | 'retained', turnId?: string) {
  if (item.mode !== 'steer') return
  recordDiagnostic({ kind: 'steering', session: diagnosticKey(sessionId),
    turn: turnId ? diagnosticKey(sessionId, turnId) : undefined,
    steerInput: diagnosticKey(sessionId, item.send.userTurn.messageId), steerState: state,
    voiceDelegated: !!item.voiceDelegated })
}

type EnqueueRequest = Extract<ChatTurnControlRequest, { type: 'enqueue' }>
export interface ChatTurnControlPorts {
  readonly store: ChatTurnControlStore
  readonly isBusy: (sessionId: string) => boolean
  readonly assertSession: (sessionId: string) => void
  readonly normalizeSend: (value: unknown) => QueuedSend
  readonly normalizeDraft: (value: unknown) => ChatUserTurnDraft
  readonly hasMessage: (sessionId: string, messageId: string) => boolean
  readonly compact?: (sessionId: string, focusInstruction: string) => Promise<ContextCompactionCommandResult>
  readonly isScheduledDeliveryCurrent?: (send: QueuedSend) => boolean
  readonly dispatch: (send: QueuedSend, scheduledDelivery?: true) => {
    admission: Promise<RendererChatCommandResult>; completion: Promise<RendererChatCommandResult>
  }
  readonly completed?: (sessionId: string, requestId: string, result: RendererChatCommandResult) => Promise<void>
  readonly prepareSteering: (send: QueuedSend, boundary: HarnessSteeringBoundary) => Promise<HarnessSteeringInput>
  readonly changed: (snapshot: ChatTurnControlChange) => void
  readonly inputAccepted: (event: Extract<HarnessEvent, { type: 'input_accepted' }>) => void
  readonly onError: (error: unknown) => void
  /** Archives the latest user turn an edited send replaces, synchronously right before its dispatch. */
  readonly replaceHistory?: (sessionId: string, messageId: string, requestId: string) => void
  /** Puts that turn back when the replacing send was never admitted; a no-op once it was. */
  readonly restoreHistory?: (sessionId: string, messageId: string) => void
}

function digest(send: QueuedSend): string {
  return createHash('sha256').update(JSON.stringify(send)).digest('hex')
}

function pendingSteering(document: ChatTurnControlDocument): ChatQueuedMessage[] {
  let afterCompact = false
  return document.queue.filter(item => {
    if (item.send.commandAction === 'compact' && item.status !== 'editing') afterCompact = true
    return item.mode === 'steer' && item.status === 'queued' && (item.force || !afterCompact && !document.pausedReason)
  })
}

function clearDispatchOverride(item: ChatQueuedMessage): ChatQueuedMessage {
  const { force: _force, delivery: _delivery, ...pending } = item
  return pending
}

function releaseQueueClaim(item: ChatQueuedMessage): ChatQueuedMessage {
  return { ...clearDispatchOverride(item), status: 'queued' }
}

/** Strip only bytes already held by this exact IPC peer; metadata and durable intent stay complete. */
export function projectImmediateQueueImages(
  snapshot: ChatTurnControlSnapshot,
  previous?: ReadonlyMap<string, readonly string[]>,
  current?: Map<string, readonly string[]>,
): ChatTurnControlChange {
  const reused: string[] = []
  const queue = snapshot.queue.map(item => {
    const attachments = item.send.userTurn.attachments
    if (!(item.delivery === 'immediate' || item.status === 'receiving') || !attachments?.some(file => file.type === 'image' && file.content)) return item
    const images = attachments.map(file => file.type === 'image' ? file.content : '')
    current?.set(item.id, images)
    const prior = previous?.get(item.id)
    if (!prior || prior.length !== images.length || images.some((content, index) => content !== prior[index])) return item
    reused.push(item.id)
    const metadata = attachments.map(file => file.type === 'image' ? { ...file, content: '' } : file)
    return { ...item, send: { ...item.send, userTurn: { ...item.send.userTurn, attachments: metadata } } }
  })
  return reused.length ? { ...snapshot, queue, reusedImageContents: reused } : snapshot
}

/** Owns ordering and durable intent. The existing dispatcher owns every execution lease. */
export class ChatTurnControlService {
  private readonly steeringListeners = new Map<string, Set<() => void>>()
  private readonly steeringState = new Map<string, NonNullable<ChatTurnControlSnapshot['steering']>>()
  private readonly waitingForTools = new Map<string, readonly string[]>()
  private readonly initialized = new Set<string>()
  private readonly draining = new Set<string>()
  private readonly wakeAgain = new Set<string>()
  private readonly broadcastImages = new Map<string, Map<string, readonly string[]>>()
  private closed = false
  constructor(private readonly ports: ChatTurnControlPorts) {}

  observeToolWait(sessionId: string, callIds: readonly string[]): void {
    if (callIds.length) this.waitingForTools.set(sessionId, callIds)
    else this.waitingForTools.delete(sessionId)
    if (this.initialized.has(sessionId)) this.publish(this.ports.store.read(sessionId))
  }

  subscribeSteering(sessionId: string, listener: () => void): () => void {
    const detachMessages = currentAgentTaskService()?.subscribeMessages(sessionId, listener)
    const listeners = this.steeringListeners.get(sessionId) ?? new Set()
    listeners.add(listener); this.steeringListeners.set(sessionId, listeners)
    return () => { detachMessages?.(); listeners.delete(listener); if (!listeners.size) this.steeringListeners.delete(sessionId) }
  }

  private clearSteeringForInput(sessionId: string, messageId?: string): void {
    if (messageId === undefined) {
      this.steeringState.delete(sessionId)
      return
    }
    const current = this.steeringState.get(sessionId)
    if (!current) return
    const remaining = current.inputIds.filter(id => id !== messageId)
    if (!remaining.length) this.steeringState.delete(sessionId)
    else if (remaining.length !== current.inputIds.length) this.steeringState.set(sessionId, { ...current, inputIds: remaining })
  }

  observeSteering(event: Extract<HarnessEvent, { type: 'steering' }>): void {
    this.steeringState.set(event.sessionId, { inputIds: event.inputIds, status: event.status, ...(event.message ? { message: event.message } : {}) })
    const document = this.load(event.sessionId)
    // Core retains a definitively rejected live steer for its next boundary.
    // Keep its queue claim until the durable input receipt or turn settlement.
    if (event.status === 'unknown' && document.queue.some(item =>
      item.status === 'receiving' && event.inputIds.includes(item.send.userTurn.messageId))) {
      const queue = document.queue.map(item => item.status === 'receiving' && event.inputIds.includes(item.send.userTurn.messageId)
        ? releaseQueueClaim(item) : item)
      this.save({ ...document, pausedReason: 'send_failed', queue })
      document.queue.forEach((item, index) => {
        if (queue[index] !== item) recordQueueState(event.sessionId, item, 'requeued', event.turnId)
      })
    } else this.publish(document)
  }

  private validated(document: ChatTurnControlDocument): ChatTurnControlDocument {
    const rejected = new Map<string, 'send' | 'draft'>()
    let restoreQueue = false
    for (const item of document.queue) {
      try {
        const send = this.ports.normalizeSend(item.send)
        if (send.commandAction && (item.mode !== 'queue' || item.replaces)) throw new Error('chat_turn_control_invalid_send')
        if (item.mode === 'steer' && requiresSeparateChatTurn(send)) restoreQueue = true
      }
      catch { rejected.set(item.id, 'send'); continue }
      try { if (item.savedDraft) this.ports.normalizeDraft(item.savedDraft) }
      catch { rejected.set(item.id, 'draft') }
    }
    const valid = this.ports.store.isolate(document, rejected)
    // Older builds could persist a forced steer before the next Core boundary.
    return restoreQueue ? { ...valid, queue: valid.queue.map(item =>
      item.mode === 'steer' && requiresSeparateChatTurn(item.send) ? { ...item, mode: 'queue' as const } : item) } : valid
  }

  private load(sessionId: string): ChatTurnControlDocument {
    this.ports.assertSession(sessionId)
    currentChatGoalController()?.ensure(sessionId)
    const stored = this.ports.store.read(sessionId)
    let document = this.validated(stored)
    if (document !== stored) document = this.ports.store.write({ ...document, queueRevision: document.revision + 1 }, document.revision)
    if (!this.initialized.has(sessionId)) {
      if (document.queue.length) {
        const received = document.queue.filter(item => this.ports.hasMessage(sessionId, item.send.userTurn.messageId))
        document = this.ports.store.write({ ...document, queueRevision: document.revision + 1, pausedReason: 'restarted',
          queue: document.queue.filter(item => !received.includes(item)).map(item => {
            return item.status === 'receiving' ? releaseQueueClaim(item) : clearDispatchOverride(item)
          }),
          receipts: [...document.receipts, ...received.map(item => this.receipt(item, 'accepted'))],
        }, document.revision)
      }
      this.initialized.add(sessionId)
    }
    return document
  }

  private receipt(item: ChatQueuedMessage, status: 'accepted' | 'cancelled') {
    return { id: item.id, digest: digest(item.send), messageId: item.send.userTurn.messageId, status }
  }

  private publish(document: ChatTurnControlDocument): ChatTurnControlSnapshot {
    const validated = this.validated(document)
    if (validated !== document) document = this.ports.store.write({ ...validated, queueRevision: document.revision + 1 }, document.revision)
    const snapshot: ChatTurnControlSnapshot = {
      version: 1, sessionId: document.sessionId, revision: document.revision, queue: document.queue,
      isolatedQueue: this.ports.store.isolatedView(document),
      ...(document.goalStorageIssue ? { goalsUnavailable: true } : {}),
      pausedReason: document.pausedReason, active: this.ports.isBusy(document.sessionId), defaultMode: this.ports.store.defaultMode(),
      ...currentChatGoalController()?.project(document),
      ...(this.steeringState.has(document.sessionId) ? { steering: this.steeringState.get(document.sessionId)! } : {}),
      ...(this.waitingForTools.has(document.sessionId) ? { waitingForTools: this.waitingForTools.get(document.sessionId)! } : {}),
    }
    const previous = this.broadcastImages.get(snapshot.sessionId)
    const current = new Map<string, readonly string[]>()
    const change = projectImmediateQueueImages(snapshot, previous, current)
    if (current.size) this.broadcastImages.set(snapshot.sessionId, current)
    else this.broadcastImages.delete(snapshot.sessionId)
    this.ports.changed(change)
    return snapshot
  }

  private save(document: ChatTurnControlDocument, queued?: ChatQueuedMessage): ChatTurnControlSnapshot {
    const snapshot = this.publish(this.ports.store.write({ ...document, queueRevision: document.revision + 1 }, document.revision))
    if (queued) recordQueueState(document.sessionId, queued, 'queued')
    if (pendingSteering(document).length > 0) {
      for (const listener of this.steeringListeners.get(document.sessionId) ?? []) listener()
    }
    return snapshot
  }

  goalsChanged(sessionId: string): void { this.publish(this.ports.store.read(sessionId)) }

  read(sessionId: string): ChatTurnControlSnapshot { return this.publish(this.load(sessionId)) }

  // A failed change notification can follow a successful queue or goal write.
  // Check the stored identity without publishing another change.
  hasStoredInput(sessionId: string, messageId: string): boolean {
    const document = this.ports.store.read(sessionId)
    return document.queue.some(item => item.send.userTurn.messageId === messageId)
      || document.receipts.some(item => item.messageId === messageId && item.status === 'accepted')
      || !!document.goals?.records.some(goal => goal.sourceMessageId === messageId)
  }

  preferences(mode?: ChatTurnControlSnapshot['defaultMode']): ChatTurnControlSnapshot['defaultMode'] {
    if (mode) {
      this.ports.store.setDefaultMode(mode)
      this.preferencesChanged()
    }
    return this.ports.store.defaultMode()
  }

  /** Publish only after the owning settings transaction committed; this never drains the queue. */
  preferencesChanged(): void {
    for (const sessionId of this.initialized) {
      try { this.publish(this.ports.store.read(sessionId)) } catch (error) { this.ports.onError(error) }
    }
  }

  enqueue(request: EnqueueRequest, options?: { scheduledDelivery?: true; voiceDelegated?: true }): ChatTurnControlSnapshot
  enqueue(request: EnqueueRequest, options: { compactIfIdle: string }): ChatTurnControlSnapshot | null
  enqueue(request: EnqueueRequest, options?: { compactIfIdle: string } | { scheduledDelivery?: true; voiceDelegated?: true }): ChatTurnControlSnapshot | null {
    if (this.closed) throw new Error('chat_turn_control_closed')
    const send = this.ports.normalizeSend(request.send)
    const document = this.load(request.sessionId)
    if (send.sessionId !== request.sessionId) throw new Error('chat_turn_control_invalid_send')
    const compact = options && 'compactIfIdle' in options
    if (compact && (request.mode !== 'queue' || request.editId || request.replaces || send.commandAction !== 'compact'
        || send.userTurn.displayContent.slice('/compact'.length).trim() !== options.compactIfIdle)) {
      throw new Error('chat_turn_control_invalid_send')
    }
    this.ports.store.assertAvailableIdentity(document, send.requestId, send.userTurn.messageId)
    const existing = document.queue.find(item => item.id === send.requestId)
    const receipt = document.receipts.find(item => item.id === send.requestId)
    if (existing || receipt) {
      if ((existing ? digest(existing.send) : receipt!.digest) !== digest(send)) throw new Error('chat_turn_control_replay_diverged')
      if (receipt?.status === 'cancelled') throw new Error('chat_turn_control_request_cancelled')
      if (receipt?.status === 'accepted' && send.commandAction !== 'compact' && !this.ports.hasMessage(request.sessionId, receipt.messageId)) {
        throw new Error('chat_turn_control_history_changed')
      }
      return this.publish(document)
    }
    if (this.ports.hasMessage(request.sessionId, send.userTurn.messageId)
        || document.queue.some(item => item.send.userTurn.messageId === send.userTurn.messageId)) {
      throw new Error('chat_turn_control_message_identity_used')
    }
    // Identity checks also apply when a composer retries after a lost queue receipt.
    // An idle return lets the caller acquire the manual lease in the same event-loop turn.
    if (compact && !this.ports.isBusy(request.sessionId) && !document.queue.some(item => item.status !== 'editing')) return null
    const edited = request.editId ? document.queue.find(item => item.id === request.editId && item.status === 'editing') : undefined
    if (request.editId && !edited) throw new Error('chat_turn_control_edit_changed')
    // Returning a failed replacement to the editor keeps what it replaces.
    const replaces = request.replaces ?? edited?.replaces
    if (replaces && send.commandAction) throw new Error('chat_turn_control_invalid_send')
    if (replaces && (!this.ports.replaceHistory || !this.ports.restoreHistory)) throw new Error('chat_turn_control_replace_unavailable')
    if (request.replaces && !this.ports.hasMessage(request.sessionId, request.replaces)) throw new Error('chat_turn_control_replace_missing')
    const compactBehindQueue = send.commandAction === 'compact' && document.queue.some(entry => entry.id !== edited?.id && entry.status !== 'editing')
    const scheduled = options && 'scheduledDelivery' in options && options.scheduledDelivery
    const immediate = !compactBehindQueue && !this.ports.isBusy(request.sessionId)
      && !document.queue.some(entry => entry.status !== 'editing' && (!document.pausedReason || entry.force))
    // A replacement is a new turn, never steering folded into the turn it replaces.
    const item: ChatQueuedMessage = { id: send.requestId, mode: immediate || replaces || requiresSeparateChatTurn(send) ? 'queue' : request.mode, status: 'queued', createdAt: Date.now(), send,
      ...(immediate ? { delivery: 'immediate' as const } : {}),
      ...(scheduled ? { scheduledDelivery: true as const } : {}),
      ...(options && 'voiceDelegated' in options && options.voiceDelegated ? { voiceDelegated: true as const } : {}),
      ...(!scheduled && !compactBehindQueue && document.pausedReason && !this.ports.isBusy(request.sessionId) ? { force: true } : {}),
      ...(replaces ? { replaces } : {}),
    }
    const result = this.save({ ...document,
      queue: edited ? document.queue.map(entry => entry === edited ? item : entry) : [...document.queue, item],
      receipts: edited ? [...document.receipts, this.receipt(edited, 'cancelled')] : document.receipts,
    }, item)
    if (!item.voiceDelegated && !item.scheduledDelivery) {
      livePerception.message(request.sessionId, '[聊天窗新消息] ' + send.userTurn.displayContent, send.userTurn.attachments)
    }
    this.wake(request.sessionId)
    return result
  }

  act(request: Exclude<ChatTurnControlRequest, { type: 'enqueue' | 'read' | 'preferences' | 'goal_create' | 'goal_action' }>): ChatTurnControlSnapshot {
    const document = this.load(request.sessionId)
    if (request.expectedRevision > document.revision || request.expectedRevision < (document.queueRevision ?? document.revision)) throw new Error('chat_turn_control_conflict')
    if (request.type === 'resume' || request.type === 'pause') {
      if (request.type === 'resume') this.clearSteeringForInput(request.sessionId)
      const result = this.save(request.type === 'pause'
        ? { ...document, pausedReason: 'user_paused', queue: document.queue.map(clearDispatchOverride) }
        : { ...document, pausedReason: null })
      if (request.type === 'resume') this.wake(request.sessionId)
      return result
    }
    if (!('itemId' in request)) throw new Error('chat_turn_control_invalid_request')
    const isolated = document.isolatedQueue?.find(entry => entry.id === request.itemId && !entry.cancelled)
    if (isolated) {
      if (request.type !== 'cancel') throw new Error('chat_turn_control_item_unavailable')
      return this.save({ ...document, isolatedQueue: document.isolatedQueue!.map(entry => entry === isolated ? { ...entry, cancelled: true } : entry) })
    }
    const item = document.queue.find(entry => entry.id === request.itemId)
    if (!item) throw new Error('chat_turn_control_item_missing')
    if (item.status === 'receiving') throw new Error('chat_turn_control_already_receiving')
    if (request.type === 'cancel') {
      this.clearSteeringForInput(request.sessionId, item.send.userTurn.messageId)
      const result = this.save({ ...document,
        queue: document.queue.filter(entry => entry !== item), receipts: [...document.receipts, this.receipt(item, 'cancelled')],
      })
      // Cancelling a replacement that never started means the edit did not happen.
      recordQueueState(request.sessionId, item, 'cancelled')
      if (item.replaces) this.restore(request.sessionId, item.replaces)
      return result
    }
    if (item.status === 'editing' && request.type === 'queue') {
      const { savedDraft: _savedDraft, ...stored } = item
      const result = this.save({ ...document, queue: document.queue.map(entry => entry === item
        ? releaseQueueClaim({ ...stored, mode: 'queue' }) : entry) })
      this.wake(request.sessionId)
      return result
    }
    if (item.status === 'editing' && request.type !== 'begin_edit') throw new Error('chat_turn_control_item_editing')
    if (request.type === 'begin_edit' && item.status !== 'editing' && document.queue.some(entry => entry.status === 'editing')) {
      throw new Error('chat_turn_control_item_editing')
    }
    const separate = requiresSeparateChatTurn(item.send)
    if ((item.replaces || separate) && request.type === 'send_now' && this.ports.isBusy(request.sessionId)) throw new Error('chat_turn_control_item_unavailable')
    if (separate && request.type === 'steer') throw new Error('chat_turn_control_item_unavailable')
    if (item.replaces && request.type === 'steer') throw new Error('chat_turn_control_replace_not_steerable')
    if (request.type === 'begin_edit' || request.type === 'send_now') {
      this.clearSteeringForInput(request.sessionId, item.send.userTurn.messageId)
    }
    const next: ChatQueuedMessage = request.type === 'begin_edit'
      ? item.status === 'editing' ? item : { ...item, status: 'editing', ...(request.savedDraft ? { savedDraft: this.ports.normalizeDraft(request.savedDraft) } : {}) }
      : { ...item, mode: request.type === 'queue' || separate || item.replaces ? 'queue' : 'steer', ...(request.type === 'send_now' ? { force: true } : {}) }
    const result = this.save({ ...document, queue: document.queue.map(entry => entry === item ? next : entry) },
      next.status === 'queued' && next.mode === 'steer' ? next : undefined)
    if (next.mode !== 'steer' || next.status === 'editing') recordQueueState(request.sessionId, item, 'cancelled')
    if (request.type !== 'begin_edit') this.wake(request.sessionId)
    return result
  }

  pause(sessionId: string, reason: ChatQueuePauseReason): void {
    // A lifecycle hook can run after the product session has already been removed.
    const document = this.ports.store.read(sessionId)
    const pausedReason = reason === 'send_failed' ? document.pausedReason ?? reason : reason
    if (!document.queue.length || document.pausedReason === pausedReason
        && !document.queue.some(item => item.force !== undefined || item.delivery !== undefined)) return
    this.save({ ...document, pausedReason, queue: document.queue.map(clearDispatchOverride) })
  }

  pauseAll(reason: ChatQueuePauseReason): void {
    for (const sessionId of this.initialized) {
      try { this.pause(sessionId, reason) } catch (error) { this.ports.onError(error) }
    }
  }

  /** Called by the actual Core runtime; never by an IPC receipt or a timer. */
  async receiveSteering(boundary: HarnessSteeringBoundary, regex?: SessionRegexRuntime): Promise<readonly HarnessSteeringInput[]> {
    if (this.closed || boundary.signal.aborted) return []
    const messages = (currentAgentTaskService()?.receiveMessages(boundary.sessionId) ?? []).map(message => regex ? { ...message, ...regex.userInput(message) } : message)
    if (!this.initialized.has(boundary.sessionId)) return messages
    try {
      const document = this.load(boundary.sessionId)
      const items = pendingSteering(document)
      if (!items.length) return messages
      // Claim synchronously before preparing content so cancel/edit cannot race its acceptance.
      this.clearSteeringForInput(boundary.sessionId)
      this.save({ ...document, queue: document.queue.map(item => items.includes(item) ? { ...item, status: 'receiving' } : item) })
      for (const item of items) recordQueueState(boundary.sessionId, item, 'preparing', boundary.turnId)
      const inputs: HarnessSteeringInput[] = [...messages]
      for (const item of items) {
        if (boundary.signal.aborted) throw new Error('chat_turn_control_stopped')
        this.ports.assertSession(boundary.sessionId)
        inputs.push(await prepareAgentHookSteering(await this.ports.prepareSteering(this.ports.normalizeSend(item.send), boundary), boundary, regex))
        recordQueueState(boundary.sessionId, item, 'prepared', boundary.turnId)
      }
      return inputs
    } catch (error) {
      try {
        this.releaseUnaccepted(boundary.sessionId)
        this.pause(boundary.sessionId, 'send_failed')
      } catch (recoveryError) { this.ports.onError(recoveryError) }
      this.ports.onError(error)
      return []
    }
  }

  accepted(sessionId: string, messageId: string, turnId?: string): void {
    const document = this.ports.store.read(sessionId)
    const item = document.queue.find(entry => entry.send.userTurn.messageId === messageId)
    if (!item) return
    if (item.send.commandAction !== 'compact' && !this.ports.hasMessage(sessionId, messageId)) throw new Error('chat_turn_control_receipt_without_commit')
    if (this.steeringState.get(sessionId)?.status === 'failed') this.clearSteeringForInput(sessionId, messageId)
    this.save({ ...document, queue: document.queue.filter(entry => entry !== item),
      receipts: [...document.receipts, this.receipt(item, 'accepted')],
    })
    recordQueueState(sessionId, item, 'retained', turnId)
  }

  steeringAccepted(event: Extract<HarnessEvent, { type: 'input_accepted' }>): void {
    currentAgentTaskService()?.acceptMessage(event.sessionId, event.inputMessage.id)
    this.accepted(event.sessionId, event.inputMessage.id, event.turnId)
    this.ports.inputAccepted(event)
  }

  private restore(sessionId: string, messageId: string): void {
    try { this.ports.restoreHistory?.(sessionId, messageId) } catch (error) { this.ports.onError(error) }
  }

  private releaseUnaccepted(sessionId: string): void {
    let document = this.ports.store.read(sessionId)
    for (const item of document.queue.filter(entry => entry.status === 'receiving')) {
      if (this.ports.hasMessage(sessionId, item.send.userTurn.messageId)) this.accepted(sessionId, item.send.userTurn.messageId)
    }
    document = this.ports.store.read(sessionId)
    const released = document.queue.filter(item => item.status === 'receiving')
    if (released.length) {
      this.save({ ...document, queue: document.queue.map(item => item.status === 'receiving' ? releaseQueueClaim(item) : item) })
      for (const item of released) recordQueueState(sessionId, item, 'requeued')
    }
  }

  settled(sessionId: string, succeeded: boolean): void {
    if (!this.initialized.has(sessionId)) return
    this.releaseUnaccepted(sessionId)
    if (!succeeded) this.pause(sessionId, 'send_failed')
    const document = this.ports.store.read(sessionId)
    const steering = this.steeringState.get(sessionId)
    if (steering && (
      steering.status === 'accepted'
      || steering.status === 'applied'
      || (succeeded && !document.queue.some(item => steering.inputIds.includes(item.send.userTurn.messageId)))
    )) {
      this.steeringState.delete(sessionId)
    }
    this.publish(document)
    this.wake(sessionId)
  }

  wake(sessionId: string): void {
    if (this.closed) return
    if (this.draining.has(sessionId)) { this.wakeAgain.add(sessionId); return }
    if (this.ports.isBusy(sessionId)) return
    this.draining.add(sessionId)
    queueMicrotask(() => { void this.drain(sessionId).catch(error => {
      this.ports.onError(error)
      try { this.pause(sessionId, 'send_failed') } catch (pauseError) { this.ports.onError(pauseError) }
    }).finally(() => {
      this.draining.delete(sessionId)
      if (this.wakeAgain.delete(sessionId)) this.wake(sessionId)
    }) })
  }

  isSessionBusy(sessionId: string) { return this.ports.isBusy(sessionId) || this.hasPendingUserWork(sessionId) }

  hasPendingUserWork(sessionId: string): boolean {
    if (!this.initialized.has(sessionId)) return false
    const document = this.validated(this.ports.store.read(sessionId))
    return document.queue.some(item => item.status !== 'editing' && (!document.pausedReason || item.force))
  }

  hasPendingSteering(sessionId: string): boolean {
    try {
      if (currentAgentTaskService()?.hasPendingMessages(sessionId) === true) return true
    } catch { /* Revoked child sessions cannot steer. */ }
    if (!this.initialized.has(sessionId)) return false
    const document = this.validated(this.ports.store.read(sessionId))
    return pendingSteering(document).length > 0
  }

  activityChanged(sessionId: string): void {
    if (this.closed || !this.initialized.has(sessionId)) return
    this.publish(this.ports.store.read(sessionId))
    this.wake(sessionId)
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.closed) return
    // A competing operation may acquire the session after enqueue and before startup.
    if (this.ports.isBusy(sessionId)) {
      const document = this.load(sessionId)
      if (document.queue.some(item => item.delivery === 'immediate' && item.status === 'queued')) this.save({ ...document,
        queue: document.queue.map(item => {
          if (item.status !== 'queued') return item
          const { delivery: _delivery, ...rest } = item
          return rest
        }),
      })
      return
    }
    while (!this.closed && !this.ports.isBusy(sessionId)) {
      const document = this.load(sessionId)
      const item = document.queue.find(entry => entry.status === 'queued' && entry.force)
        ?? (!document.pausedReason ? document.queue.find(entry => entry.status === 'queued') : undefined)
      if (!item) return
      if (item.scheduledDelivery && this.ports.isScheduledDeliveryCurrent?.(item.send) === false) {
        this.act({ type: 'cancel', sessionId, itemId: item.id, expectedRevision: document.revision })
        continue
      }
      if (item.scheduledDelivery && currentChatGoalController()?.consumeScheduledWake(document, item)) continue
      this.save({ ...document, queue: document.queue.map(entry => entry === item ? { ...entry, status: 'receiving' } : entry) })
      let result: RendererChatCommandResult
      let replaced = false, admitted = false
      try {
        if (item.send.commandAction === 'compact') {
          const compacted = await this.ports.compact?.(sessionId, item.send.userTurn.displayContent.slice('/compact'.length).trim())
          if (!compacted || compacted.status === 'failed') throw new Error(compacted?.reason ?? 'chat_compaction_failed')
          this.accepted(sessionId, item.send.userTurn.messageId)
          continue
        }
        // The replaced turn leaves the timeline only now, so a waiting or failed replacement never hides it.
        if (item.replaces) { this.ports.replaceHistory!(sessionId, item.replaces, item.id); replaced = true }
        const send = this.ports.normalizeSend(item.send)
        const handle = item.scheduledDelivery === true ? this.ports.dispatch(send, true) : this.ports.dispatch(send)
        const admission = await handle.admission
        admitted = admission.ok === true
        if (admission.ok) {
          this.clearSteeringForInput(sessionId)
          this.accepted(sessionId, item.send.userTurn.messageId)
        }
        result = await handle.completion
      } catch (error) { this.ports.onError(error); result = { ok: false } }
      try { await this.ports.completed?.(sessionId, item.send.requestId, result) } catch (error) { this.ports.onError(error) }
      if (replaced && !admitted) this.restore(sessionId, item.replaces!)
      this.releaseUnaccepted(sessionId)
      if (!result.ok || result.outcome?.status === 'incomplete') {
        // A withdrawn timer may have lost its owner during dispatch admission.
        // Let the normal dequeue check retire it without pausing unrelated messages.
        if (!admitted && item.scheduledDelivery && this.ports.isScheduledDeliveryCurrent?.(item.send) === false) continue
        this.pause(sessionId, 'send_failed')
        return
      }
    }
  }

  shutdown(): void { this.closed = true; this.pauseAll('restarted') }
}

// Main owns installation/shutdown; dispatch adapters only consume the active owner.
let activeService: ChatTurnControlService | undefined
export function installChatTurnControlService(ports: ChatTurnControlPorts): ChatTurnControlService {
  activeService = new ChatTurnControlService(ports)
  return activeService
}
export function currentChatTurnControlService(): ChatTurnControlService | undefined { return activeService }
