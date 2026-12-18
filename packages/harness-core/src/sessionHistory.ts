// SPDX-License-Identifier: MPL-2.0
import { retainInputTextForHistory } from './context.js'
import { readHarnessNestedToolSource } from './nestedTools.js'
import {
  decodeHarnessMessage,
  decodeHarnessDeferredSessionSnapshot,
  decodeHarnessSessionSnapshotBoundary,
  decodeHarnessSessionSnapshotRevision,
} from './sessionCodec.js'
import type {
  HarnessMessage,
  HarnessSessionSnapshot,
  HarnessStorageHistoryRewriteInput,
  HarnessTurnSnapshot,
  JsonObject,
} from './types.js'

export type HarnessSessionHistoryPlanningOperation =
  | HarnessStorageHistoryRewriteInput['operation']
  | 'branch'

export type HarnessSessionHistoryErrorReason =
  | 'boundary_not_found'
  | 'boundary_role_invalid'
  | 'boundary_splits_turn'
  | 'replacement_identity_mismatch'
  | 'replay_user_not_tail'
  | 'running_turn'
  | 'target_matches_source'

export class HarnessSessionHistoryError extends Error {
  readonly code = 'session_history_operation_invalid'

  constructor(
    readonly sessionId: string,
    readonly operation: HarnessSessionHistoryPlanningOperation,
    readonly reason: HarnessSessionHistoryErrorReason,
    message: string,
  ) {
    super(message)
    this.name = 'HarnessSessionHistoryError'
  }
}

interface HarnessSessionHistoryRewritePlanInput {
  readonly snapshot: unknown
  readonly boundaryMessageId: string
  readonly updatedAt: number
  readonly signal: AbortSignal
}

export interface HarnessSessionEditAndResendPlanInput
  extends HarnessSessionHistoryRewritePlanInput {
  /** Omit for an exact resend of the retained user message. */
  readonly replacementMessage?: unknown
}

export type HarnessSessionRegeneratePlanInput = HarnessSessionHistoryRewritePlanInput

export type HarnessSessionRevertPlanInput = HarnessSessionHistoryRewritePlanInput

export type HarnessSessionBranchCheckpointRetention =
  | 'through_boundary'
  | 'before_boundary'

export interface HarnessSessionBranchSnapshotInput {
  readonly snapshot: unknown
  /** Omit to clone the entire settled session head, including trailing failed or incomplete turns. */
  readonly boundaryMessageId?: string
  readonly targetSessionId: string
  readonly createdAt: number
  /** Undefined inherits the source Core metadata; a value replaces it. */
  readonly metadata?: JsonObject
  /**
   * 'through_boundary' (default) retains checkpoints covering <= retained.messages.length.
   * 'before_boundary' retains only checkpoints strictly prior to the boundary (< retained.messages.length).
   */
  readonly checkpointRetention?: HarnessSessionBranchCheckpointRetention
  /** Host transactions can retain validated immutable message handles until the branch is committed. */
  readonly preserveDeferredMessages?: boolean
}

interface MessageBoundary {
  readonly message: HarnessMessage
  readonly index: number
}

interface RetainedTranscript {
  readonly messages: readonly HarnessMessage[]
  readonly turns: readonly HarnessTurnSnapshot[]
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${label} must be a non-empty string.`)
  }
  return value
}

function requireSafeTimestamp(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new TypeError(
      `${label} must be a safe integer greater than or equal to ${minimum}.`,
    )
  }
  return Number(value)
}

function requireAbortSignal(value: unknown): AbortSignal {
  if (
    typeof value !== 'object'
    || value === null
    || typeof (value as { aborted?: unknown }).aborted !== 'boolean'
    || typeof (value as { addEventListener?: unknown }).addEventListener !== 'function'
    || typeof (value as { removeEventListener?: unknown }).removeEventListener !== 'function'
  ) {
    throw new TypeError('signal must be an AbortSignal.')
  }
  return value as AbortSignal
}

function requireMutableHistory(
  snapshot: HarnessSessionSnapshot,
  operation: HarnessSessionHistoryPlanningOperation,
): void {
  if (snapshot.turns.some((turn) => turn.status === 'running')) {
    throw new HarnessSessionHistoryError(
      snapshot.id,
      operation,
      'running_turn',
      `Harness session history cannot ${operation} while a turn is running: ${snapshot.id}`,
    )
  }
}

function requireBoundary(
  snapshot: HarnessSessionSnapshot,
  boundaryMessageId: unknown,
  operation: HarnessSessionHistoryPlanningOperation,
): MessageBoundary {
  const id = requireIdentifier(boundaryMessageId, 'boundaryMessageId')
  const index = snapshot.messages.findIndex((message) => message.id === id)
  const message = snapshot.messages[index]
  if (!message) {
    throw new HarnessSessionHistoryError(
      snapshot.id,
      operation,
      'boundary_not_found',
      `Harness session history boundary was not found: ${id}`,
    )
  }
  return Object.freeze({ message, index })
}

function invalidBoundaryRole(
  snapshot: HarnessSessionSnapshot,
  operation: HarnessSessionHistoryPlanningOperation,
  boundary: MessageBoundary,
  expected: string,
): never {
  throw new HarnessSessionHistoryError(
    snapshot.id,
    operation,
    'boundary_role_invalid',
    `Harness session ${operation} boundary must be ${expected}, not ${boundary.message.role}.`,
  )
}

function findOutputOwner(
  snapshot: HarnessSessionSnapshot,
  messageId: string,
): HarnessTurnSnapshot | undefined {
  return snapshot.turns.find((turn) => turn.outputMessageIds.includes(messageId))
}

function requireOutputOwner(
  snapshot: HarnessSessionSnapshot,
  operation: HarnessSessionHistoryPlanningOperation,
  boundary: MessageBoundary,
): HarnessTurnSnapshot {
  const owner = findOutputOwner(snapshot, boundary.message.id)
  if (!owner) {
    throw new HarnessSessionHistoryError(
      snapshot.id,
      operation,
      'boundary_splits_turn',
      `Harness session ${operation} assistant boundary has no owning turn.`,
    )
  }
  return owner
}

function requireAssistantOutputOwner(
  snapshot: HarnessSessionSnapshot,
  operation: 'regenerate' | 'branch',
  boundary: MessageBoundary,
): HarnessTurnSnapshot {
  if (boundary.message.role !== 'assistant') {
    return invalidBoundaryRole(snapshot, operation, boundary, 'an assistant message')
  }
  return requireOutputOwner(snapshot, operation, boundary)
}

function retainTranscript(
  snapshot: HarnessSessionSnapshot,
  operation: HarnessSessionHistoryPlanningOperation,
  retainedMessageCount: number,
  droppedTurnIds: ReadonlySet<string>,
): RetainedTranscript {
  const messages = snapshot.messages.slice(0, retainedMessageCount)
  const retainedMessageIds = new Set(messages.map((message) => message.id))
  const turns: HarnessTurnSnapshot[] = []

  for (const turn of snapshot.turns) {
    const inputRetained = retainedMessageIds.has(turn.inputMessageId)
    const retainedOutputCount = turn.outputMessageIds.reduce(
      (count, messageId) => count + Number(retainedMessageIds.has(messageId)),
      0,
    )
    if (!inputRetained) {
      if (retainedOutputCount > 0) {
        throw new HarnessSessionHistoryError(
          snapshot.id,
          operation,
          'boundary_splits_turn',
          `Harness session ${operation} boundary retains output without its turn input.`,
        )
      }
      continue
    }
    // Steering user messages are real history boundaries. Retain only complete
    // earlier segments; leave a replayed user tail unowned for the next turn.
    if (turn.steeringMessageIds?.length) {
      const segmentBoundary = snapshot.messages[retainedMessageCount]?.role === 'user'
        ? retainedMessageCount : snapshot.messages[retainedMessageCount - 1]?.role === 'user'
          ? retainedMessageCount - 1 : retainedMessageCount
      const outputMessageIds = turn.outputMessageIds.filter((id) => retainedMessageIds.has(id))
      const steeringMessageIds = turn.steeringMessageIds.filter((id) => (
        snapshot.messages.findIndex((message) => message.id === id) < segmentBoundary
      ))
      if (outputMessageIds.length < turn.outputMessageIds.length
          || steeringMessageIds.length < turn.steeringMessageIds.length) {
        if (outputMessageIds.length === 0 && droppedTurnIds.has(turn.id)) continue
        const nextInputIndex = snapshot.messages.findIndex((message) => (
          turn.steeringMessageIds?.includes(message.id) && snapshot.messages.indexOf(message) >= segmentBoundary
        ))
        if (nextInputIndex !== segmentBoundary) {
          throw new HarnessSessionHistoryError(snapshot.id, operation, 'boundary_splits_turn',
            'A steered turn can be split only at a user input boundary.')
        }
        const {
          assistantMessageId: _assistantMessageId, assistantMetadata: _assistantMetadata,
          samplingCheckpoint: _samplingCheckpoint, outcome: _outcome, error: _error,
          pendingAssistant: _pendingAssistant, ...prefix
        } = turn
        turns.push(Object.freeze({
          ...prefix, status: 'completed' as const,
          completedAt: Math.max(turn.startedAt, messages.at(-1)?.createdAt ?? turn.startedAt),
          outputMessageIds: Object.freeze(outputMessageIds),
          steeringMessageIds: Object.freeze(steeringMessageIds),
        }))
        continue
      }
    }
    if (droppedTurnIds.has(turn.id)) {
      if (retainedOutputCount > 0) {
        throw new HarnessSessionHistoryError(
          snapshot.id,
          operation,
          'boundary_splits_turn',
          `Harness session ${operation} boundary retains output from a replayed turn.`,
        )
      }
      continue
    }
    // A later retry or runtime continuation can share a retained user while its output is
    // beyond the branch boundary. It does not make the retained turn partial.
    if ((turn.retryOf !== undefined || turn.continuationOf !== undefined)
        && retainedOutputCount === 0 && turn.outputMessageIds.length > 0) continue
    if (retainedOutputCount === turn.outputMessageIds.length) {
      turns.push(turn)
      continue
    }
    throw new HarnessSessionHistoryError(
      snapshot.id,
      operation,
      'boundary_splits_turn',
      `Harness session ${operation} boundary would retain only part of a turn.`,
    )
  }

  return Object.freeze({
    messages: Object.freeze(messages),
    turns: Object.freeze(turns),
  })
}

function requireReplayUserTail(
  snapshot: HarnessSessionSnapshot,
  operation: 'regenerate' | 'revert',
  turn: HarnessTurnSnapshot,
  retainedMessageCount: number,
): void {
  if (snapshot.messages[retainedMessageCount - 1]?.id !== turn.inputMessageId) {
    throw new HarnessSessionHistoryError(
      snapshot.id,
      operation,
      'replay_user_not_tail',
      `Harness session ${operation} cannot retain its replay user as the transcript tail.`,
    )
  }
}

function planRewrite(input: {
  readonly source: HarnessSessionSnapshot
  readonly boundaryMessageId: string
  readonly operation: HarnessStorageHistoryRewriteInput['operation']
  readonly retainedMessageCount: number
  readonly checkpointMessageCount: number
  readonly droppedTurnIds: ReadonlySet<string>
  readonly updatedAt: number
  readonly signal: AbortSignal
  readonly replacement?: Readonly<{
    index: number
    message: HarnessMessage
  }>
}): HarnessStorageHistoryRewriteInput {
  if (input.source.revision === Number.MAX_SAFE_INTEGER) {
    throw new TypeError('snapshot.revision cannot be incremented safely.')
  }
  const updatedAt = requireSafeTimestamp(
    input.updatedAt,
    'updatedAt',
    input.source.updatedAt,
  )
  const signal = requireAbortSignal(input.signal)
  const retained = retainTranscript(
    input.source,
    input.operation,
    input.retainedMessageCount,
    input.droppedTurnIds,
  )
  const messages = [...retained.messages]
  if (input.replacement) messages[input.replacement.index] = input.replacement.message
  const historyMetadata = retainInputTextForHistory(input.source.metadata, messages, input.replacement?.message.id)
  const snapshot = decodeHarnessSessionSnapshotRevision({
    ...input.source,
    ...(historyMetadata && { metadata: historyMetadata }),
    revision: input.source.revision + 1,
    updatedAt,
    messages,
    turns: retained.turns,
    contextCheckpoints: input.source.contextCheckpoints.filter(
      (checkpoint) => checkpoint.sourceMessageCount <= input.checkpointMessageCount,
    ),
  }, input.source)
  return Object.freeze({
    snapshot,
    expectedRevision: input.source.revision,
    retainedMessageCount: snapshot.messages.length,
    operation: input.operation,
    boundaryMessageId: input.boundaryMessageId,
    signal,
  })
}

/**
 * Plans edit-and-resend or exact resend while retaining the selected user as
 * an unowned transcript tail for an explicit Core input-message reuse.
 */
export function planHarnessSessionEditAndResend(
  input: Readonly<HarnessSessionEditAndResendPlanInput>,
): HarnessStorageHistoryRewriteInput {
  const source = decodeHarnessSessionSnapshotBoundary(input.snapshot)
  const operation = 'edit_resend' as const
  requireMutableHistory(source, operation)
  const boundary = requireBoundary(source, input.boundaryMessageId, operation)
  if (boundary.message.role !== 'user') {
    return invalidBoundaryRole(source, operation, boundary, 'a user message')
  }
  const replacement = input.replacementMessage === undefined
    ? boundary.message
    : decodeHarnessMessage(input.replacementMessage)
  if (
    replacement.id !== boundary.message.id
    || replacement.role !== 'user'
    || replacement.createdAt !== boundary.message.createdAt
  ) {
    throw new HarnessSessionHistoryError(
      source.id,
      operation,
      'replacement_identity_mismatch',
      'Harness session edit replacement must preserve the user id, role, and createdAt.',
    )
  }
  return planRewrite({
    source,
    boundaryMessageId: boundary.message.id,
    operation,
    retainedMessageCount: boundary.index + 1,
    // A replayed user must remain raw Provider input, not disappear inside a
    // checkpoint summary that was allowed to cover the old transcript tail.
    checkpointMessageCount: boundary.index,
    droppedTurnIds: new Set(source.turns.filter((turn) => turn.inputMessageId === boundary.message.id).map((turn) => turn.id)),
    updatedAt: input.updatedAt,
    signal: input.signal,
    replacement: Object.freeze({ index: boundary.index, message: replacement }),
  })
}

/** Removes one complete turn's outputs and retains its user tail. */
export function planHarnessSessionRegenerate(
  input: Readonly<HarnessSessionRegeneratePlanInput>,
): HarnessStorageHistoryRewriteInput {
  const source = decodeHarnessSessionSnapshotBoundary(input.snapshot)
  const operation = 'regenerate' as const
  requireMutableHistory(source, operation)
  const boundary = requireBoundary(source, input.boundaryMessageId, operation)
  const owner = requireAssistantOutputOwner(source, operation, boundary)
  const steeringInput = source.messages.slice(0, boundary.index).reverse().find((message) => (
    owner.steeringMessageIds?.includes(message.id)
  ))
  if (steeringInput) {
    const userIndex = source.messages.indexOf(steeringInput)
    return planRewrite({
      source, operation, boundaryMessageId: boundary.message.id,
      retainedMessageCount: userIndex + 1, checkpointMessageCount: userIndex,
      droppedTurnIds: new Set(), updatedAt: input.updatedAt, signal: input.signal,
    })
  }
  const firstOutputId = source.turns.find((turn) => turn.inputMessageId === owner.inputMessageId)?.outputMessageIds[0]
  const retainedMessageCount = firstOutputId === undefined
    ? -1
    : source.messages.findIndex((message) => message.id === firstOutputId)
  if (retainedMessageCount < 1) {
    throw new HarnessSessionHistoryError(
      source.id,
      operation,
      'boundary_splits_turn',
      'Harness session regenerate turn has no persisted output boundary.',
    )
  }
  requireReplayUserTail(source, operation, owner, retainedMessageCount)
  return planRewrite({
    source,
    boundaryMessageId: boundary.message.id,
    operation,
    retainedMessageCount,
    // Keep the replay user outside every retained compaction checkpoint.
    checkpointMessageCount: retainedMessageCount - 1,
    droppedTurnIds: new Set(source.turns.filter((turn) => turn.inputMessageId === owner.inputMessageId).map((turn) => turn.id)),
    updatedAt: input.updatedAt,
    signal: input.signal,
  })
}

/**
 * Plans delete-from-here. Assistant boundaries rewind to their owning turn's
 * first output so no partial tool batch or partially owned turn can survive.
 */
export function planHarnessSessionRevert(
  input: Readonly<HarnessSessionRevertPlanInput>,
): HarnessStorageHistoryRewriteInput {
  const source = decodeHarnessSessionSnapshotBoundary(input.snapshot)
  const operation = 'revert' as const
  requireMutableHistory(source, operation)
  const boundary = requireBoundary(source, input.boundaryMessageId, operation)
  if (boundary.message.role === 'user') {
    return planRewrite({
      source,
      boundaryMessageId: boundary.message.id,
      operation,
      retainedMessageCount: boundary.index,
      checkpointMessageCount: boundary.index,
      droppedTurnIds: new Set(),
      updatedAt: input.updatedAt,
      signal: input.signal,
    })
  }
  if (boundary.message.role !== 'assistant') {
    return invalidBoundaryRole(source, operation, boundary, 'a user or assistant message')
  }
  const owner = requireOutputOwner(source, operation, boundary)
  const steeringInput = source.messages.slice(0, boundary.index).reverse().find((message) => (
    owner.steeringMessageIds?.includes(message.id)
  ))
  if (steeringInput) {
    const userIndex = source.messages.indexOf(steeringInput)
    return planRewrite({
      source, operation, boundaryMessageId: boundary.message.id,
      retainedMessageCount: userIndex + 1, checkpointMessageCount: userIndex + 1,
      droppedTurnIds: new Set(), updatedAt: input.updatedAt, signal: input.signal,
    })
  }
  const firstOutputId = source.turns.find((turn) => turn.inputMessageId === owner.inputMessageId)?.outputMessageIds[0]
  const retainedMessageCount = firstOutputId === undefined
    ? -1
    : source.messages.findIndex((message) => message.id === firstOutputId)
  if (retainedMessageCount < 1) {
    throw new HarnessSessionHistoryError(
      source.id,
      operation,
      'boundary_splits_turn',
      'Harness session revert turn has no persisted output boundary.',
    )
  }
  requireReplayUserTail(source, operation, owner, retainedMessageCount)
  return planRewrite({
    source,
    boundaryMessageId: boundary.message.id,
    operation,
    retainedMessageCount,
    checkpointMessageCount: retainedMessageCount,
    droppedTurnIds: new Set(source.turns.filter((turn) => turn.inputMessageId === owner.inputMessageId).map((turn) => turn.id)),
    updatedAt: input.updatedAt,
    signal: input.signal,
  })
}

/** Alias using the product-facing truncate terminology. */
export const planHarnessSessionTruncate = planHarnessSessionRevert

/**
 * Creates a revision-zero branch snapshot through a user or complete assistant
 * turn boundary. An intermediate assistant boundary expands through the owning
 * turn's final output; a user boundary drops its former owning turn.
 */
export function createHarnessSessionBranchSnapshot(
  input: Readonly<HarnessSessionBranchSnapshotInput>,
): HarnessSessionSnapshot {
  const source = decodeHarnessSessionSnapshotBoundary(input.snapshot)
  const operation = 'branch' as const
  requireMutableHistory(source, operation)
  const checkpointRetention = input.checkpointRetention ?? 'through_boundary'
  if (
    checkpointRetention !== 'through_boundary'
    && checkpointRetention !== 'before_boundary'
  ) {
    throw new TypeError(
      'checkpointRetention must be "through_boundary" or "before_boundary".',
    )
  }
  const boundary = input.boundaryMessageId === undefined
    ? null
    : requireBoundary(source, input.boundaryMessageId, operation)
  if (!boundary && source.messages.length === 0) {
    throw new HarnessSessionHistoryError(
      source.id,
      operation,
      'boundary_not_found',
      'Harness session branch source has no messages.',
    )
  }
  const targetSessionId = requireIdentifier(input.targetSessionId, 'targetSessionId')
  if (targetSessionId === source.id) {
    throw new HarnessSessionHistoryError(
      source.id,
      operation,
      'target_matches_source',
      'Harness session branch target must differ from its source.',
    )
  }
  const createdAt = requireSafeTimestamp(input.createdAt, 'createdAt')
  let retained: RetainedTranscript
  if (!boundary) {
    retained = Object.freeze({
      messages: source.messages,
      turns: source.turns,
    })
  } else {
    const droppedTurnIds = new Set<string>()
    let retainedMessageCount = boundary.index + 1
    if (boundary.message.role === 'user') {
      for (const turn of source.turns) {
        if (turn.inputMessageId === boundary.message.id) {
          droppedTurnIds.add(turn.id)
        }
      }
    } else if (boundary.message.role === 'assistant') {
      const owner = requireAssistantOutputOwner(source, operation, boundary)
      const nextSteeringIndex = source.messages.findIndex((message, index) => (
        index > boundary.index && owner.steeringMessageIds?.includes(message.id)
      ))
      const finalOutputId = nextSteeringIndex < 0 ? owner.outputMessageIds.at(-1)
        : source.messages[nextSteeringIndex - 1]?.id
      const finalOutputIndex = finalOutputId === undefined
        ? -1
        : source.messages.findIndex((message) => message.id === finalOutputId)
      if (finalOutputIndex < boundary.index) {
        throw new HarnessSessionHistoryError(
          source.id,
          operation,
          'boundary_splits_turn',
          'Harness session branch cannot resolve the owning turn output boundary.',
        )
      }
      retainedMessageCount = finalOutputIndex + 1
    } else {
      return invalidBoundaryRole(source, operation, boundary, 'a user or assistant message')
    }
    retained = retainTranscript(
      source,
      operation,
      retainedMessageCount,
      droppedTurnIds,
    )
  }
  const metadata = retainInputTextForHistory(input.metadata ?? source.metadata, retained.messages)
  const decode = input.preserveDeferredMessages ? decodeHarnessDeferredSessionSnapshot : decodeHarnessSessionSnapshotBoundary
  return decode({
    schemaVersion: source.schemaVersion,
    id: targetSessionId,
    revision: 0,
    createdAt,
    updatedAt: createdAt,
    ...(source.modelId === undefined ? {} : { modelId: source.modelId }),
    ...(source.systemPrompt === undefined ? {} : { systemPrompt: source.systemPrompt }),
    ...(source.systemPromptCachePrefixLength === undefined
      ? {} : { systemPromptCachePrefixLength: source.systemPromptCachePrefixLength }),
    messages: retained.messages,
    turns: retained.turns,
    contextCheckpoints: source.contextCheckpoints.filter((checkpoint) => (
      checkpointRetention === 'before_boundary'
        ? checkpoint.sourceMessageCount < retained.messages.length
        : checkpoint.sourceMessageCount <= retained.messages.length
    )),
    ...(metadata === undefined ? {} : { metadata }),
  })
}

export interface HarnessSessionLivePrefixBranchInput {
  readonly snapshot: unknown
  readonly targetSessionId: string
  readonly createdAt: number
  /** Optional turn boundary (e.g. the currently dispatching parent turn) before which the cut must stop. */
  readonly beforeTurnId?: string
  /**
   * When true, if the stopping running turn (`beforeTurnId` when still running,
   * or a running tail turn) already owns one or more closed, balanced assistant/tool
   * rounds ahead of an unsettled tool batch, retains that closed intra-turn prefix
   * instead of discarding the entire running turn.
   */
  readonly includeClosedRunningTurnPrefix?: boolean
  readonly metadata?: JsonObject
}

export interface HarnessSessionLivePrefixCut {
  readonly empty: boolean
  readonly retainedTurnCount: number
  readonly retainedMessageCount: number
  readonly boundaryMessageId?: string
  readonly droppedTurnIds: readonly string[]
  readonly stopReason?:
    | 'empty_source'
    | 'before_turn'
    | 'running_tail'
    | 'intra_turn_closed_prefix'
    | 'incomplete_turn'
    | 'unowned_user_tail'
}

export interface HarnessSessionLivePrefixBranchResult {
  readonly snapshot: HarnessSessionSnapshot
  readonly cut: HarnessSessionLivePrefixCut
}

function sliceClosedIntraTurnPrefix(
  source: HarnessSessionSnapshot,
  turn: HarnessTurnSnapshot,
  messageIndexById: ReadonlyMap<string, number>,
  priorRetainedMessageCount: number,
  createdAt: number,
): Readonly<{ slicedTurn: HarnessTurnSnapshot; retainedMessageCount: number }> | undefined {
  if (turn.outcome !== undefined) return undefined
  const inputIndex = messageIndexById.get(turn.inputMessageId)
  if (inputIndex === undefined || inputIndex !== priorRetainedMessageCount) return undefined
  if (source.messages[inputIndex]?.role !== 'user') return undefined

  const ownedOutputIds = new Set(turn.outputMessageIds)
  const ownedSteeringIds = new Set(turn.steeringMessageIds ?? [])
  const pending = new Map<string, { name: string; async: boolean }>()
  const nested = new Map<string, { parentCallId: string; toolName: string; settled: boolean }>()
  let lastClosedOutputIndex: number | undefined

  for (let index = inputIndex + 1; index < source.messages.length; index += 1) {
    const msg = source.messages[index]!
    const isOutput = ownedOutputIds.has(msg.id)
    const isSteering = ownedSteeringIds.has(msg.id)
    if (!isOutput && !isSteering) break
    if (isSteering) {
      if (msg.role !== 'user') break
      if ([...pending.values()].some((call) => !call.async)) break
      continue
    }
    if (msg.role !== 'assistant' && msg.role !== 'tool') break
    if (msg.delivery === 'async') {
      if (pending.size === 0 && nested.size === 0) lastClosedOutputIndex = index
      continue
    }
    const origin = readHarnessNestedToolSource(msg)
    if (origin) {
      const parent = pending.get(origin.parentCallId)
      if (!parent) break
      if (msg.toolCalls?.length === 1) {
        const call = msg.toolCalls[0]!
        if (nested.has(call.id) || pending.has(call.id)) break
        nested.set(call.id, { parentCallId: origin.parentCallId, toolName: call.name, settled: false })
      } else if (msg.toolResult) {
        const call = nested.get(msg.toolResult.callId)
        if (!call || call.settled || call.toolName !== msg.toolResult.toolName || call.parentCallId !== origin.parentCallId) break
        call.settled = true
      } else {
        break
      }
      continue
    }
    if (msg.toolResult) {
      const call = pending.get(msg.toolResult.callId)
      if (!call || call.name !== msg.toolResult.toolName || [...nested.values()].some((child) => child.parentCallId === msg.toolResult!.callId && !child.settled)) {
        break
      }
      pending.delete(msg.toolResult.callId)
      for (const [id, child] of nested) {
        if (child.parentCallId === msg.toolResult.callId) nested.delete(id)
      }
      if (pending.size === 0 && nested.size === 0) {
        lastClosedOutputIndex = index
      }
      continue
    }
    if (pending.size > 0 && [...pending.values()].some((call) => !call.async)) break
    if (msg.toolCalls?.length) {
      let duplicate = false
      for (const call of msg.toolCalls) {
        if (pending.has(call.id)) {
          duplicate = true
          break
        }
        pending.set(call.id, { name: call.name, async: call.async === true })
      }
      if (duplicate) break
    } else if (pending.size === 0 && nested.size === 0) {
      lastClosedOutputIndex = index
    }
  }

  if (lastClosedOutputIndex === undefined) return undefined
  const retainedMessageCount = lastClosedOutputIndex + 1
  const outputMessageIds = turn.outputMessageIds.filter((id) => {
    const idx = messageIndexById.get(id)
    return idx !== undefined && idx > inputIndex && idx < retainedMessageCount
  })
  if (outputMessageIds.length === 0) return undefined
  const steeringMessageIds = (turn.steeringMessageIds ?? []).filter((id) => {
    const idx = messageIndexById.get(id)
    return idx !== undefined && idx > inputIndex && idx < retainedMessageCount
  })
  const slicedTurn: HarnessTurnSnapshot = Object.freeze({
    id: turn.id,
    status: 'cancelled' as const,
    startedAt: turn.startedAt,
    completedAt: Math.max(turn.startedAt, createdAt, turn.completedAt ?? 0),
    inputMessageId: turn.inputMessageId,
    ...(steeringMessageIds.length > 0 ? { steeringMessageIds: Object.freeze(steeringMessageIds) } : {}),
    outputMessageIds: Object.freeze(outputMessageIds),
    ...(turn.retryOf === undefined ? {} : { retryOf: turn.retryOf }),
    ...(turn.continuationOf === undefined ? {} : { continuationOf: turn.continuationOf }),
    ...(turn.runtimeId === undefined ? {} : { runtimeId: turn.runtimeId }),
    ...(turn.modelId === undefined ? {} : { modelId: turn.modelId }),
  })
  return Object.freeze({ slicedTurn, retainedMessageCount })
}

/**
 * Pure read-only prefix planner for delegating from a live (potentially running)
 * parent session. Extracts the contiguous, closed prefix of settled turns from
 * the beginning of the transcript without mutating the source or relaxing
 * `requireMutableHistory` on destructive history operations.
 */
export function planHarnessSessionLivePrefixBranch(
  input: Readonly<HarnessSessionLivePrefixBranchInput>,
): HarnessSessionLivePrefixBranchResult {
  const source = decodeHarnessSessionSnapshotBoundary(input.snapshot)
  const targetSessionId = requireIdentifier(input.targetSessionId, 'targetSessionId')
  if (targetSessionId === source.id) {
    throw new HarnessSessionHistoryError(
      source.id,
      'branch',
      'target_matches_source',
      'Harness session branch target must differ from its source.',
    )
  }
  const createdAt = requireSafeTimestamp(input.createdAt, 'createdAt')
  const beforeTurnId = input.beforeTurnId === undefined
    ? undefined
    : requireIdentifier(input.beforeTurnId, 'beforeTurnId')
  if (
    input.includeClosedRunningTurnPrefix !== undefined
    && typeof input.includeClosedRunningTurnPrefix !== 'boolean'
  ) {
    throw new TypeError('includeClosedRunningTurnPrefix must be a boolean.')
  }
  const includeClosedRunningTurnPrefix = input.includeClosedRunningTurnPrefix === true

  const messageIndexById = new Map<string, number>()
  for (const [index, message] of source.messages.entries()) {
    messageIndexById.set(message.id, index)
  }

  const retainedTurns: HarnessTurnSnapshot[] = []
  const droppedTurnIds: string[] = []
  const balancedPrefixes = new Uint8Array(source.messages.length + 1)
  const openCalls = new Set<string>()
  let scannedMessages = 0
  let validPairings = true
  let retainedMessageCount = 0
  let stopReason: HarnessSessionLivePrefixCut['stopReason'] =
    source.turns.length === 0 ? 'empty_source' : undefined
  let cutting = false

  for (const turn of source.turns) {
    if (cutting) {
      droppedTurnIds.push(turn.id)
      continue
    }
    if (beforeTurnId !== undefined && turn.id === beforeTurnId) {
      if (includeClosedRunningTurnPrefix && turn.status === 'running') {
        const sliced = sliceClosedIntraTurnPrefix(
          source,
          turn,
          messageIndexById,
          retainedMessageCount,
          createdAt,
        )
        if (sliced !== undefined) {
          retainedTurns.push(sliced.slicedTurn)
          retainedMessageCount = sliced.retainedMessageCount
          stopReason = 'intra_turn_closed_prefix'
          cutting = true
          continue
        }
      }
      stopReason = 'before_turn'
      cutting = true
      droppedTurnIds.push(turn.id)
      continue
    }
    if (turn.status === 'running') {
      if (includeClosedRunningTurnPrefix) {
        const sliced = sliceClosedIntraTurnPrefix(
          source,
          turn,
          messageIndexById,
          retainedMessageCount,
          createdAt,
        )
        if (sliced !== undefined) {
          retainedTurns.push(sliced.slicedTurn)
          retainedMessageCount = sliced.retainedMessageCount
          stopReason = 'intra_turn_closed_prefix'
          cutting = true
          continue
        }
      }
      stopReason = 'running_tail'
      cutting = true
      droppedTurnIds.push(turn.id)
      continue
    }
    if (turn.outcome !== undefined || turn.outputMessageIds.length === 0) {
      stopReason = 'incomplete_turn'
      cutting = true
      droppedTurnIds.push(turn.id)
      continue
    }
    const lastOutputId = turn.outputMessageIds.at(-1)!
    const lastOutputIndex = messageIndexById.get(lastOutputId)
    const inputIndex = messageIndexById.get(turn.inputMessageId)
    if (lastOutputIndex === undefined || inputIndex === undefined || lastOutputIndex < inputIndex) {
      stopReason = 'incomplete_turn'
      cutting = true
      droppedTurnIds.push(turn.id)
      continue
    }
    // Verify balanced tool calls and tool results across messages up through lastOutputIndex.
    while (scannedMessages <= lastOutputIndex) {
      const msg = source.messages[scannedMessages++]!
      for (const call of msg.toolCalls ?? []) openCalls.add(call.id)
      if (msg.toolResult && !openCalls.delete(msg.toolResult.callId)) validPairings = false
      balancedPrefixes[scannedMessages] = Number(validPairings && openCalls.size === 0)
    }
    if (!balancedPrefixes[lastOutputIndex + 1]) {
      stopReason = 'incomplete_turn'
      cutting = true
      droppedTurnIds.push(turn.id)
      continue
    }
    retainedTurns.push(turn)
    retainedMessageCount = Math.max(retainedMessageCount, lastOutputIndex + 1)
  }

  if (!stopReason && retainedMessageCount < source.messages.length) {
    stopReason = 'unowned_user_tail'
  }

  const retainedMessages = source.messages.slice(0, retainedMessageCount)
  const metadata = retainInputTextForHistory(input.metadata ?? source.metadata, retainedMessages)
  const snapshot = decodeHarnessSessionSnapshotBoundary({
    schemaVersion: source.schemaVersion,
    id: targetSessionId,
    revision: 0,
    createdAt,
    updatedAt: createdAt,
    ...(source.modelId === undefined ? {} : { modelId: source.modelId }),
    ...(source.systemPrompt === undefined ? {} : { systemPrompt: source.systemPrompt }),
    ...(source.systemPromptCachePrefixLength === undefined
      ? {} : { systemPromptCachePrefixLength: source.systemPromptCachePrefixLength }),
    messages: retainedMessages,
    turns: retainedTurns,
    contextCheckpoints: source.contextCheckpoints.filter(
      (checkpoint) => checkpoint.sourceMessageCount <= retainedMessages.length,
    ),
    ...(metadata === undefined ? {} : { metadata }),
  })

  const boundaryMessageId = retainedMessages.at(-1)?.id
  return Object.freeze({
    snapshot,
    cut: Object.freeze({
      empty: retainedMessages.length === 0,
      retainedTurnCount: retainedTurns.length,
      retainedMessageCount: retainedMessages.length,
      ...(boundaryMessageId === undefined ? {} : { boundaryMessageId }),
      droppedTurnIds: Object.freeze(droppedTurnIds),
      ...(stopReason === undefined ? {} : { stopReason }),
    }),
  })
}
