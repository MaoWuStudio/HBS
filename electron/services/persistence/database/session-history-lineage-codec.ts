// SPDX-License-Identifier: MPL-2.0
export const SESSION_HISTORY_MESSAGE_SNAPSHOT_SCHEMA_VERSION = 2 as const
export const SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND = 'message_snapshot_v2' as const

export interface SessionHistoryLineageMessage {
  readonly id: string
  readonly sessionId: string
  readonly role: string
  readonly content: string
  readonly backendType?: string | null
  readonly modelId?: string | null
  readonly modelLabel?: string | null
  readonly providerLabel?: string | null
  readonly thinking?: string | null
  readonly timestamp: number
  readonly historySequence: number
  readonly isComplete: boolean | number
  readonly agentName?: string | null
  readonly segments?: string | null
  readonly toolCalls?: string | null
  readonly attachments?: string | null
  readonly metadata?: string | null
}

export type NormalizedSessionHistoryLineageMessage =
  Required<Omit<SessionHistoryLineageMessage, 'isComplete'>> & { isComplete: boolean }

export type SessionHistoryCanonicalMessage = Omit<
  NormalizedSessionHistoryLineageMessage,
  'sessionId'
>

interface SessionHistoryMessageSnapshotV2 {
  readonly schemaVersion: typeof SESSION_HISTORY_MESSAGE_SNAPSHOT_SCHEMA_VERSION
  readonly message: SessionHistoryCanonicalMessage
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Session history ${label} must be a non-empty string.`)
  }
  return value
}

function optionalString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new Error(`Session history ${label} must be a string or null.`)
  }
  return value
}

function normalizedTimestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Session history message timestamp must be finite.')
  }
  return Math.max(0, Math.floor(value))
}

function normalizedHistorySequence(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error('Session history message sequence must be a positive safe integer.')
  }
  return Number(value)
}

function normalizedCompletion(value: unknown): boolean {
  if (value === true || value === 1) return true
  if (value === false || value === 0) return false
  throw new Error('Session history message completion state is invalid.')
}

export function normalizeSessionHistoryLineageMessage(
  value: SessionHistoryLineageMessage,
): NormalizedSessionHistoryLineageMessage {
  return {
    id: requiredString(value.id, 'message id'),
    sessionId: requiredString(value.sessionId, 'session id'),
    role: requiredString(value.role, 'message role'),
    content: typeof value.content === 'string' ? value.content : '',
    backendType: optionalString(value.backendType, 'backend type'),
    modelId: optionalString(value.modelId, 'model id'),
    modelLabel: optionalString(value.modelLabel, 'model label'),
    providerLabel: optionalString(value.providerLabel, 'provider label'),
    thinking: optionalString(value.thinking, 'thinking'),
    timestamp: normalizedTimestamp(value.timestamp),
    historySequence: normalizedHistorySequence(value.historySequence),
    isComplete: normalizedCompletion(value.isComplete),
    agentName: optionalString(value.agentName, 'agent name'),
    segments: optionalString(value.segments, 'segments'),
    toolCalls: optionalString(value.toolCalls, 'tool calls'),
    attachments: optionalString(value.attachments, 'attachments'),
    metadata: optionalString(value.metadata, 'metadata'),
  }
}

function snapshotFromMessage(
  value: SessionHistoryLineageMessage,
): SessionHistoryMessageSnapshotV2 {
  const { sessionId: _sessionId, ...message } = normalizeSessionHistoryLineageMessage(value)
  return {
    schemaVersion: SESSION_HISTORY_MESSAGE_SNAPSHOT_SCHEMA_VERSION,
    message,
  }
}

export function serializeSessionHistoryMessageSnapshot(
  value: SessionHistoryLineageMessage,
): string {
  return JSON.stringify(snapshotFromMessage(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function parseSessionHistoryMessageSnapshot(
  serialized: string,
): SessionHistoryCanonicalMessage {
  let parsed: unknown
  try {
    parsed = JSON.parse(serialized)
  } catch (error) {
    throw new Error('Session history message snapshot is not valid JSON.', { cause: error })
  }
  if (
    !isRecord(parsed)
    || parsed.schemaVersion !== SESSION_HISTORY_MESSAGE_SNAPSHOT_SCHEMA_VERSION
    || !isRecord(parsed.message)
  ) {
    throw new Error('Session history message snapshot schema is invalid.')
  }
  const message = parsed.message
  const normalized = normalizeSessionHistoryLineageMessage({
    id: message.id as string,
    sessionId: 'canonical',
    role: message.role as string,
    content: message.content as string,
    backendType: message.backendType as string | null,
    modelId: message.modelId as string | null,
    modelLabel: message.modelLabel as string | null,
    providerLabel: message.providerLabel as string | null,
    thinking: message.thinking as string | null,
    timestamp: message.timestamp as number,
    historySequence: message.historySequence as number,
    isComplete: message.isComplete as boolean,
    agentName: message.agentName as string | null,
    segments: message.segments as string | null,
    toolCalls: message.toolCalls as string | null,
    attachments: message.attachments as string | null,
    metadata: message.metadata as string | null,
  })
  const { sessionId: _sessionId, ...canonical } = normalized
  return canonical
}

export function sessionHistoryMessagesEqual(
  left: SessionHistoryLineageMessage,
  right: SessionHistoryLineageMessage,
): boolean {
  // The canonical row contains only scalar fields. Escaping entire transcripts
  // (including embedded JSON/image strings) just to compare them blocks Main
  // on every activity checkpoint and history read.
  const first = normalizeSessionHistoryLineageMessage(left)
  const second = normalizeSessionHistoryLineageMessage(right)
  // A branch can own a projection of its parent's immutable entry.
  return (Object.keys(first) as Array<keyof NormalizedSessionHistoryLineageMessage>)
    .every(key => key === 'sessionId' || first[key] === second[key])
}
