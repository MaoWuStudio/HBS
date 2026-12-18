// SPDX-License-Identifier: MPL-2.0
import { normalizeAgentProfiles, type AgentProfile } from '@shared/agents/agentProfiles'
import { readSubagentProfiles, type SubagentProfilesSnapshot } from '@shared/agents/subagentProfiles'
import { loadConfig, updateConfig, type AppConfig } from '../../config/config-store'
import { getExtensionManager } from '../../extensions/extension-manager-instance'

export function loadSubagentProfiles(config: AppConfig = loadConfig(), personas: readonly AgentProfile[] = normalizeAgentProfiles(config.agentProfiles)): SubagentProfilesSnapshot {
  const local = readSubagentProfiles(config.subagentProfiles, personas)
  if (config.appearance?.customizationSafeMode) return local
  const native = personas.filter(persona => !persona.backendType || persona.backendType === 'native_agent')
  const persona = native.find(item => item.active && item.id === 'master') ?? native.find(item => item.active)
  if (!persona) return local
  const ids = new Set(local.profiles.map(profile => profile.id))
  let contributions: ReturnType<ReturnType<typeof getExtensionManager>['listAgentContributionsSync']>
  try { contributions = getExtensionManager().listAgentContributionsSync() }
  catch { return local } // Extension storage can be unavailable independently of local profiles.
  const roles = contributions.flatMap(({ packageId, agent }) => {
    const id = `plugin:${packageId}:${agent.id}`
    if (ids.has(id)) return []
    ids.add(id)
    return [{ id, name: agent.name, description: agent.description, enabled: true, personaId: persona.id,
      extensionAgent: { packageId, agentId: agent.id },
      ...(agent.thinkingTier ? { thinkingTier: agent.thinkingTier } : {}),
      ...(agent.inputBudgetTokens !== undefined ? { inputBudgetTokens: agent.inputBudgetTokens } : {}),
      ...(agent.contextTurns !== undefined ? { contextTurns: agent.contextTurns } : {}),
    }]
  })
  return roles.length ? { ...local, profiles: [...local.profiles, ...roles] } : local
}
export function saveSubagentProfiles(input: unknown): SubagentProfilesSnapshot {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('subagent_profiles_update_invalid')
  const update = input as Record<string, unknown>
  if (Object.keys(update).some(key => key !== 'expectedRevision' && key !== 'profiles')) throw new Error('subagent_profiles_update_invalid')
  const config = loadConfig(), personas = normalizeAgentProfiles(config.agentProfiles)
  const current = readSubagentProfiles(config.subagentProfiles, personas)
  if (update.expectedRevision !== current.revision) throw new Error('subagent_profiles_revision_conflict')
  const next = readSubagentProfiles({ version: 1, revision: current.revision + 1, profiles: update.profiles }, personas)
  const userIds = new Set(current.profiles.map(profile => profile.id))
  const editable = next.profiles.filter(profile => !profile.extensionAgent)
  if (editable.some(profile => profile.id.startsWith('plugin:') && !userIds.has(profile.id))) throw new Error('subagent_profile_read_only')
  updateConfig({ subagentProfiles: { ...next, profiles: editable } })
  return loadSubagentProfiles()
}
