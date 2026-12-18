// SPDX-License-Identifier: MPL-2.0
import { surfaceServers, type PluginInstallScope } from '@shared/extensions/pluginInstallScope'
import { loadAgentProfiles, saveAgentProfiles, updateConfig } from '../config/config-store'
import { invalidateAllSessionRuntimeAssetInventories } from '../harness/agents/agent-runtime-assembly'

/** Called only after a trusted UI choice or a scope-specific approval. No login or route changes. */
export function bindMarketplaceServers(ids: readonly string[], scope: PluginInstallScope, remove = false): void {
  const selected = new Set(ids.filter(Boolean))
  if (!selected.size) return
  if (scope.kind === 'surface') {
    updateConfig(current => {
      const bindings = current.pluginSurfaceBindings
      const previous = surfaceServers(bindings, scope.surfaceId)
      const next = remove ? previous.filter(id => !selected.has(id)) : [...new Set([...previous, ...selected])]
      return { pluginSurfaceBindings: { ...(bindings && typeof bindings === 'object' ? bindings : {}), [scope.surfaceId]: next } }
    })
  } else if (scope.kind === 'profile' || scope.kind === 'global') {
    const profiles = loadAgentProfiles()
    const target = scope.kind === 'profile' ? profiles.find(item => item.id === scope.profileId)
      : profiles.find(item => item.defaultForChat) ?? profiles[0]
    if (!target) throw new Error('plugin_install_profile_missing')
    const refs = target.mcpRefs ?? []
    const next = remove ? refs.filter(ref => !selected.has(ref.id)) : [
      ...refs, ...[...selected].filter(id => !refs.some(ref => ref.id === id)).map(id => ({ kind: 'mcp-server' as const, id })),
    ]
    if (next.length === refs.length) return
    saveAgentProfiles(profiles.map(item => item.id === target.id ? { ...item, mcpRefs: next } : item))
  } else return
  invalidateAllSessionRuntimeAssetInventories()
}
