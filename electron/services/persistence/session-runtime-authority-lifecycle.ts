// SPDX-License-Identifier: MPL-2.0
export type MainSessionRuntimeAuthorityRevocationReason =
  | 'context_reset'
  | 'messages_cleared'
  | 'session_archived'
  | 'session_deleted'
  | 'sessions_deleted'
  | 'session_trashed'
  | 'provisional_session_aborted'
  | 'chat_session_cleared'
  | 'chat_generation_stopped'
  | 'assistant_turn_commit_failed'
  | 'session_history_dev_reset'
  | 'worktree_removed'
  /** An edit replaced the latest user turn; only work started by `archivedTurnIds` is retired. */
  | 'history_rewound'

export interface MainSessionRuntimeAuthorityRevocation {
  readonly sessionId: string
  readonly generation: number
  readonly originLiveCallId?: string
  readonly reason: MainSessionRuntimeAuthorityRevocationReason
  /** Present only for `history_rewound`: the Core turns that left the history. */
  readonly archivedTurnIds?: readonly string[]
  /** Present for `history_rewound`: message IDs removed from the active rollout (including steering segments). */
  readonly archivedMessageIds?: readonly string[]
  /** Present for `history_rewound`: tool-call IDs removed from the active rollout (including post-steering calls). */
  readonly archivedToolCallIds?: readonly string[]
}

type MainSessionRuntimeAuthorityRevoker = (
  revocation: Readonly<MainSessionRuntimeAuthorityRevocation>,
) => void

const generations = new Map<string, number>()
const revokers = new Set<MainSessionRuntimeAuthorityRevoker>()

function normalizeSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= 512 && !normalized.includes('\0')
    ? normalized
    : undefined
}

/**
 * Returns the process-local Main lifecycle generation for a session id. The
 * value is evidence only when retained inside another opaque Main token.
 */
export function getMainSessionRuntimeAuthorityGeneration(sessionIdInput: unknown): number {
  const sessionId = normalizeSessionId(sessionIdInput)
  return sessionId ? generations.get(sessionId) ?? 0 : -1
}

/**
 * Registers a narrow Main-owned lifecycle observer. Persistence owns the
 * revocation event; concrete Provider and tool runtimes remain behind their
 * own composition-root subscriber.
 */
export function registerMainSessionRuntimeAuthorityRevoker(
  revoker: MainSessionRuntimeAuthorityRevoker,
): () => void {
  revokers.add(revoker)
  return () => revokers.delete(revoker)
}

/**
 * Revokes the current session incarnation before destructive persistence.
 * Generation advances before observers run, so even an observer failure keeps
 * already-issued mutation policies fail-closed. The caller must abort its
 * storage mutation if an observer throws.
 */
export interface MainSessionHistoryRewindDetails {
  readonly archivedTurnIds?: readonly string[]
  readonly archivedMessageIds?: readonly string[]
  readonly archivedToolCallIds?: readonly string[]
}

type RevocationDetails = MainSessionHistoryRewindDetails & { readonly originLiveCallId?: string }

export function revokeMainSessionRuntimeAuthority(
  sessionIdInput: unknown,
  reason: MainSessionRuntimeAuthorityRevocationReason,
  archivedTurnsOrDetails?: readonly string[] | Readonly<RevocationDetails>,
): Readonly<MainSessionRuntimeAuthorityRevocation> {
  const sessionId = normalizeSessionId(sessionIdInput)
  if (!sessionId) throw new Error('session_runtime_authority_session_id_invalid')
  const generation = (generations.get(sessionId) ?? 0) + 1
  generations.set(sessionId, generation)
  const details: RevocationDetails | undefined = Array.isArray(archivedTurnsOrDetails)
    ? { archivedTurnIds: archivedTurnsOrDetails }
    : archivedTurnsOrDetails as RevocationDetails | undefined
  const revocation = Object.freeze({
    sessionId,
    generation,
    reason,
    ...(reason === 'chat_generation_stopped' && details?.originLiveCallId ? { originLiveCallId: details.originLiveCallId } : {}),
    ...(reason === 'history_rewound'
      ? {
          archivedTurnIds: Object.freeze([...details?.archivedTurnIds ?? []]),
          ...(details?.archivedMessageIds ? { archivedMessageIds: Object.freeze([...details.archivedMessageIds]) } : {}),
          ...(details?.archivedToolCallIds ? { archivedToolCallIds: Object.freeze([...details.archivedToolCallIds]) } : {}),
        }
      : {}),
  })
  for (const revoker of [...revokers]) {
    revoker(revocation)
  }
  return revocation
}
