// SPDX-License-Identifier: MPL-2.0
import type { AgentConfigSummary } from '@shared/agents/agentProfileProtocol'
import {
  PROVISIONAL_SESSION_METADATA_KEY,
  readSessionProvisionalMetadata,
  stripProvisionalSessionMetadata,
} from '@shared/chat/provisionalSessionLifecycle'
import {
  compactRendererSessionIndexEntry,
  projectSessionIndexNavigationFields,
} from '@shared/chat/sessionIndexProjection'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function settingsMetadata(metadata: Record<string, unknown> | null) {
  return metadata && Object.hasOwn(metadata, PROVISIONAL_SESSION_METADATA_KEY)
    ? stripProvisionalSessionMetadata(metadata) : metadata
}

/** Keep ownership on the index entry only. A cached settings object must
 * never restore a token omitted by a newer authoritative index. */
export function mergeSessionIndexEntry(previous: SessionInfo | undefined, incoming: SessionInfo): SessionInfo {
  const draft = readSessionProvisionalMetadata(incoming)
  // A delayed empty-draft snapshot cannot supersede its first committed turn.
  if (draft && previous && previous.messageCount > 0) return previous
  const merged = { ...previous, ...incoming }
  if (draft) merged.provisionalDraft = draft
  else delete merged.provisionalDraft
  if (merged.metadata) merged.metadata = settingsMetadata(merged.metadata)
  return merged
}

export function hydrateSessionIndexEntryMetadata(
  session: SessionInfo,
  metadata: Record<string, unknown> | null,
  source: 'snapshot' | 'patch' = 'snapshot',
): SessionInfo {
  const agentConfig = isRecord(metadata?.agentConfig)
    ? metadata.agentConfig as AgentConfigSummary
    : undefined
  const { provisionalDraft: _previousProvisional, ...baseSession } = session
  // Settings patch receipts intentionally omit the Main-owned token. Only a
  // full read can change ownership, including clearing it after finalization.
  const { provisionalDraft, ...navigation } = projectSessionIndexNavigationFields(metadata, session.messageCount)
  const draft = source === 'patch' ? readSessionProvisionalMetadata(session) : provisionalDraft
  return {
    ...baseSession,
    ...navigation,
    ...(draft ? { provisionalDraft: draft } : {}),
    ...(session.sessionKind === 'agent_task' || session.sessionKind === 'secretary' ? { sessionKind: session.sessionKind } : {}),
    agentConfig,
    metadata: settingsMetadata(metadata),
  }
}

export function retainOnlyActiveSessionMetadata(
  sessions: readonly SessionInfo[],
  activeSessionId: string | null,
): SessionInfo[] {
  return sessions.map((session) => (
    session.id === activeSessionId
      ? session
      : compactRendererSessionIndexEntry(session)
  ))
}
