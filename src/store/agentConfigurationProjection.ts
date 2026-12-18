// SPDX-License-Identifier: MPL-2.0
import type { AgentManagementChanged } from '@shared/contracts/agentManagement'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { hydrateSessionIndexEntryMetadata } from './sessionIndexMetadataHydration'

/** Updates only the named session fields; unrelated turns, drafts and model selection stay intact. */
export function projectAgentConfigurationChange(sessions: SessionInfo[], event: AgentManagementChanged): SessionInfo[] {
  const patch = event.session
  if (!patch) return sessions
  return sessions.map(session => {
    if (session.id !== patch.sessionId) return session
    const value = (key: string, item: unknown) => key === 'agentConfig' && item && typeof item === 'object'
      ? ['id', 'name', 'role'].map(field => (item as Record<string, unknown>)[field]) : item
    const same = (key: string, left: unknown, right: unknown) => JSON.stringify(value(key, left)) === JSON.stringify(value(key, right))
    // New chat activity does not make an older configuration receipt stale.
    // A newer edit to a touched field does; never replace that edit with this receipt.
    if (session.updatedAt > patch.updatedAt && [...Object.keys(patch.set), ...patch.remove].some(key => {
      const current = session.metadata?.[key] ?? (key === 'agentConfig' ? session.agentConfig : undefined)
      return !same(key, current, patch.before[key]) && !same(key, current, patch.set[key])
    })) return session
    const metadata = { ...session.metadata, ...patch.set }
    if (patch.set.agentConfig && typeof patch.set.agentConfig === 'object') {
      const identity = patch.set.agentConfig as Record<string, unknown>
      metadata.agentConfig = { ...session.agentConfig, ...session.metadata?.agentConfig as object, id: identity.id, name: identity.name, role: identity.role }
    }
    for (const key of patch.remove) delete metadata[key]
    return { ...hydrateSessionIndexEntryMetadata(session, metadata, 'patch'), updatedAt: Math.max(session.updatedAt, patch.updatedAt) }
  })
}
