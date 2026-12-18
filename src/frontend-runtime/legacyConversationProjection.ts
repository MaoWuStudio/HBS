// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { HbsMessageView } from '@hongbaoshu/frontend-api/experimental'
import { isAssistantActivityInFlight } from '@/features/chat/activity/chatSessionActivity'
import { normalizeProviderActivities, normalizeProviderTurnOutcome } from '@shared/providers/providerActivity'

export type LegacyMessageStatus = HbsMessageView['status']
export type LegacyMessageState = HbsMessageView

export interface LegacyConversationProjection {
  readonly sessionId: string | null
  readonly items: readonly LegacyMessageState[]
  readonly activity: 'idle' | 'in_progress'
}

export interface LegacyMessageProjector {
  project(messages: readonly ChatMessage[]): readonly LegacyMessageState[]
}

const EMPTY_MESSAGES: readonly LegacyMessageState[] = Object.freeze([])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function finiteTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function strictAssistantErrorMessage(message: ChatMessage): string | null {
  if (message.role !== 'assistant') return null

  const turnError = isRecord(message.meta?.turnError) ? message.meta.turnError : null
  if (!turnError) return null

  const code = typeof turnError.code === 'string' ? turnError.code.trim() : ''
  const errorMessage = typeof turnError.message === 'string'
    ? turnError.message.trim()
    : ''
  const occurredAt = turnError.occurredAt
  if (
    turnError.source !== 'bridge'
    || !code
    || !errorMessage
    || typeof occurredAt !== 'number'
    || !Number.isFinite(occurredAt)
  ) {
    return null
  }

  return errorMessage
}

function projectLegacyMessageState(message: ChatMessage): LegacyMessageState {
  const errorMessage = strictAssistantErrorMessage(message)
  const activities = message.role === 'assistant' ? normalizeProviderActivities(message.meta?.providerActivities) : undefined
  const outcome = message.role === 'assistant' ? normalizeProviderTurnOutcome(message.meta?.turnOutcome) : undefined
  const status: LegacyMessageStatus = errorMessage === null
    && isAssistantActivityInFlight(message)
    ? 'in_progress'
    : 'settled'

  return Object.freeze({
    id: message.id,
    role: message.role,
    text: message.content,
    createdAt: finiteTimestamp(message.timestamp),
    status,
    ...(outcome ? { outcome: Object.freeze(outcome) } : {}),
    ...(activities?.length ? { providerActivities: Object.freeze(activities.map((activity) => Object.freeze({
      id: activity.id, tool: activity.tool, provider: activity.provider, protocol: activity.protocol,
      status: activity.status, declared: activity.declared,
      ...(activity.action ? { action: activity.action } : {}),
      ...(activity.query ? { query: activity.query } : {}),
      ...(activity.sources ? { sources: Object.freeze(activity.sources.map((source) => Object.freeze({ url: source.url, title: source.title }))) } : {}),
    }))) } : {}),
    ...(errorMessage !== null
      ? { error: Object.freeze({ message: errorMessage }) }
      : {}),
  })
}

export function createLegacyMessageProjector(): LegacyMessageProjector {
  // Workbench Store messages follow immutable update semantics. Reusing a
  // source object therefore safely reuses its narrow public DTO, including
  // when history prepends shift that object to a different array index.
  const projectedBySource = new WeakMap<ChatMessage, LegacyMessageState>()
  let source: readonly ChatMessage[] | undefined
  let snapshot: readonly LegacyMessageState[] = EMPTY_MESSAGES

  return Object.freeze({
    project(messages: readonly ChatMessage[]): readonly LegacyMessageState[] {
      if (messages === source) return snapshot

      const next = new Array<LegacyMessageState>(messages.length)
      let changed = messages.length !== snapshot.length
      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]!
        let projected = projectedBySource.get(message)
        if (!projected) {
          projected = projectLegacyMessageState(message)
          projectedBySource.set(message, projected)
        }
        next[index] = projected
        if (snapshot[index] !== projected) changed = true
      }

      source = messages
      if (changed) snapshot = Object.freeze(next)
      return snapshot
    },
  })
}

export function projectLegacyMessageStates(
  messages: readonly ChatMessage[],
): readonly LegacyMessageState[] {
  return createLegacyMessageProjector().project(messages)
}

export function createPublicConversationProjector() {
  const projector = createLegacyMessageProjector()
  let previous: (LegacyConversationProjection & { itemsIdentity: object }) | undefined
  let rows: readonly ChatMessage[] | undefined
  return (publicSessionId: string | null, messages: readonly ChatMessage[]) => {
    const source = publicSessionId ? messages : EMPTY_SOURCE
    if (previous && previous.sessionId === publicSessionId && (rows === source
      || rows?.length === source.length && source.every((row, i) => row === rows![i]))) return previous
    rows = source
    let items: readonly LegacyMessageState[] | undefined
    let active = false
    for (let i = source.length - 1; i >= 0 && !active; i--) {
      const message = source[i]!
      active = isAssistantActivityInFlight(message) && strictAssistantErrorMessage(message) === null
    }
    previous = Object.freeze({
      sessionId: publicSessionId,
      itemsIdentity: source,
      activity: active ? 'in_progress' as const : 'idle' as const,
      get items() { return items ??= projector.project(source) },
    })
    return previous
  }
}

const EMPTY_SOURCE: readonly ChatMessage[] = Object.freeze([])
