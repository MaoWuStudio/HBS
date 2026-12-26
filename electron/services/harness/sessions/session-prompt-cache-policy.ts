// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { SESSION_PROMPT_CACHE_KEY, type SessionCacheTarget, type SessionCacheView } from '@shared/chat/sessionPromptCache'
import { readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import { sessionCacheRoute } from '@shared/providers/promptCacheOptions'
import { readSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { readCacheOverride, storedCacheOverrides } from '../../routing/session-prompt-cache'
import { loadConfig } from '../../config/config-store'
import { getDb, getSessionSecurityInstanceId } from '../../persistence/database/app-database'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from '../../persistence/database/ordinary-chat-session-admissibility'
import { patchMainSessionMetadataFieldsInDatabase } from '../../persistence/database/session-metadata-write'
import { ContextPolicyError } from '../context/conversation-context-policy'

export function sessionPromptCachePolicy(target: SessionCacheTarget, change?: { expectedRevision: string; value: unknown }): SessionCacheView | null {
  const db = getDb()
  const { sessionId, provider, model } = target
  const tx = db.transaction(() => {
    const admission = inspectOrdinaryChatSessionAdmissibilityInDatabase(db, sessionId)
    const session = admission.status === 'admissible' ? admission.session : null
    const instance = session && getSessionSecurityInstanceId(sessionId)
    const metadata = session?.metadata
    if (!instance || !session || readSessionProvisionalMetadata(session) || metadata?.workspaceSlot ||
      metadata?.extensionAssistantApp || metadata?.extensionBackground || metadata?.secretaryBackground ||
      metadata?.sessionProfile === 'extension-agent' || metadata?.archivedAt != null) {
      throw new ContextPolicyError('not_found', 'Conversation unavailable.')
    }
    const channel = loadConfig(['providers']).providers[provider]
    const route = sessionCacheRoute(provider, model, channel)
    if (!route) {
      if (change) throw new ContextPolicyError('conflict', 'Prompt cache options changed.')
      return null
    }
    const { key, choices, channelDefault } = route
    const values = storedCacheOverrides(metadata)
    if (!values || (Object.hasOwn(values, key) && readCacheOverride(values, key, choices) === null)) {
      throw new ContextPolicyError('unavailable', 'Unrecognized saved prompt cache option.')
    }
    const view = (saved: Record<string, unknown>): SessionCacheView => ({
      protocol: route.protocol, choices, channelDefault, override: readCacheOverride(saved, key, choices),
      revision: createHash('sha256').update(JSON.stringify([sessionId, instance, key, model, route.baseUrl, channelDefault,
        readSessionExecutionRoute(metadata ?? null), metadata?.preferredModelId, metadata?.preferredApiProvider, saved])).digest('hex'),
    })
    const previous = view(values)
    if (!change) return previous
    if (previous.revision !== change.expectedRevision) throw new ContextPolicyError('conflict', 'Refresh the current prompt cache settings.')
    if (change.value !== null && !choices.some(choice => choice === change.value)) {
      throw new ContextPolicyError('invalid_input', 'Invalid prompt cache selection.')
    }
    if (previous.override === change.value) return previous
    const next: Record<string, unknown> = { ...values, revision: randomUUID() }
    if (change.value === null) delete next[key]
    else next[key] = change.value
    patchMainSessionMetadataFieldsInDatabase(db, sessionId, { set: { [SESSION_PROMPT_CACHE_KEY]: next } })
    return view(next)
  })
  return change ? tx.immediate() : tx.deferred()
}
