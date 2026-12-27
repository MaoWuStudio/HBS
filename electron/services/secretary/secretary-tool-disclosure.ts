// SPDX-License-Identifier: MPL-2.0
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import type { SessionRuntimeAssemblyResult } from '../harness/agents/agent-runtime-assembly'

const catalogTools = ['manage_skills', 'manage_plugins', 'configure_service', 'manage_model_library', 'manage_local_models', 'update_settings', 'configure_provider'] as const
export const secretaryGovernanceTools = ['secretary_profile', ...catalogTools] as const
const deferred = new Set<string>([...catalogTools, 'live_watch'])

// These names have the same owner only in an admitted secretary session.
export const secretaryToolGrant = (name: string) => name === 'schedule' ? 'secretary_routines' : name
export const secretaryModelToolName = (name: string) => name === 'secretary_routines' ? 'schedule' : name

export function secretaryCatalogEnabled(assembly: SessionRuntimeAssemblyResult | null | undefined, available: boolean) {
  return Boolean(available && assembly?.secretarySession && assembly.secretarySettingsCatalog
    && assembly.toolPreferences?.access_tool_catalog !== false && sceneAllowsBuiltin(assembly.builtinTools, 'access_tool_catalog'))
}

/** Partition only names already admitted by role, service owners and route. */
export function secretaryCatalogNames(names: readonly string[], enabled: boolean) {
  return enabled ? names.filter(name => deferred.has(resolveBuiltinToolLogicalName(name))) : []
}
