// SPDX-License-Identifier: MPL-2.0
import { readPluginInstallScope, type PluginInstallScope } from './pluginMarketplaceFilters'
export { readPluginInstallScope, type PluginInstallScope } from './pluginMarketplaceFilters'
export type PluginInstallOrigin = 'marketplace' | 'chat' | 'agent' | 'provider' | 'dependency'

export function resolvePluginInstallScope(origin: PluginInstallOrigin, sessionId?: string | null, explicit?: PluginInstallScope): PluginInstallScope {
  if (explicit) {
    if (explicit.kind === 'session' && !sessionId?.trim()) throw new Error('plugin_install_session_required')
    return readPluginInstallScope(explicit)
  }
  if (origin === 'provider') return { kind: 'provider' }
  if ((origin === 'chat' || origin === 'agent') && sessionId?.trim()) return { kind: 'session' }
  return { kind: 'install' }
}

export function surfaceServers(raw: unknown, surfaceId: string): readonly string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, surfaceId)) return []
  const value = (raw as Record<string, unknown>)[surfaceId]
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())) : []
}
