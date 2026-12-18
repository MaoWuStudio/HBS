// SPDX-License-Identifier: MPL-2.0
import { defaultAgentProfiles, type AgentProfile, type AgentReasoningPreference } from './agentProfiles'

export interface SubagentProfile {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly enabled: boolean
  readonly personaId: string
  readonly model?: { readonly provider: string; readonly model: string }
  readonly thinkingTier?: AgentReasoningPreference
  readonly permissionMode?: 'request' | 'approve_for_me'
  readonly inputBudgetTokens?: number
  readonly contextTurns?: number
  /** Host-projected, read-only package role. Never saved to user configuration. */
  readonly extensionAgent?: { readonly packageId: string; readonly agentId: string }
}
export interface SubagentProfilesSnapshot {
  readonly version: 1
  readonly revision: number
  readonly profiles: readonly SubagentProfile[]
}
export interface SubagentProfilesUpdate {
  readonly expectedRevision: number
  readonly profiles: readonly SubagentProfile[]
}

/** Dispatch choices are independent of personas: execution reuses the general persona. */
export const defaultSubagentProfiles: readonly SubagentProfile[] = [
  { id: 'master', name: '通用协作', description: '适合独立的调查、分析、写作及综合任务；返回可供父智能体继续使用的结果、依据与未决事项。', enabled: true, personaId: 'master' },
  { id: 'coder', name: '执行者', description: '适合范围和目标明确的实现、修复或文档修改；完成相关验证，报告实际改动和剩余问题。派遣时明确负责范围与验收标准。', enabled: true, personaId: 'master' },
  { id: 'reviewer', name: '审查者', description: '适合独立检查方案、代码或产物；报告有证据的问题、触发条件与影响。任务仅要求审查时，不自行修改。', enabled: true, personaId: 'reviewer' },
]
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim())
const natural = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
export function isSubagentProfile(value: unknown): value is SubagentProfile {
  return record(value)
    && text(value.id) && text(value.name) && typeof value.description === 'string' && typeof value.enabled === 'boolean' && text(value.personaId)
    && (value.model === undefined || record(value.model) && text(value.model.provider) && text(value.model.model))
    && (value.thinkingTier === undefined || ['off', 'low', 'mid', 'high', 'xhigh', 'max'].includes(String(value.thinkingTier)))
    && (value.permissionMode === undefined || value.permissionMode === 'request' || value.permissionMode === 'approve_for_me')
    && (value.inputBudgetTokens === undefined || natural(value.inputBudgetTokens) && value.inputBudgetTokens > 0)
    && (value.contextTurns === undefined || natural(value.contextTurns))
    && (value.extensionAgent === undefined || record(value.extensionAgent)
      && text(value.extensionAgent.packageId) && text(value.extensionAgent.agentId)
      && value.id === `plugin:${value.extensionAgent.packageId}:${value.extensionAgent.agentId}`)
}
/** Unsupported documents are retained on disk and surfaced, never replaced with defaults. */
export function readSubagentProfiles(value: unknown, personas: readonly AgentProfile[]): SubagentProfilesSnapshot {
  if (value === undefined) {
    const nativePersonas = personas.filter(persona => !persona.backendType || persona.backendType === 'native_agent')
    const usesDefaultPresentation = (persona: AgentProfile) => defaultAgentProfiles.some(preset => preset.id === persona.id && preset.name === persona.name && preset.role === persona.role)
    const profiles = nativePersonas.map(persona => {
      const preset = usesDefaultPresentation(persona) ? defaultSubagentProfiles.find(profile => profile.id === persona.id) : undefined
      return { id: persona.id, name: preset?.name ?? persona.name, description: preset?.description ?? persona.role, enabled: persona.active, personaId: persona.id }
    })
    const general = nativePersonas.find(persona => persona.id === 'master')
    if (general && usesDefaultPresentation(general) && !personas.some(persona => persona.id === 'coder')) profiles.splice(profiles.findIndex(profile => profile.id === 'master') + 1, 0,
      { ...defaultSubagentProfiles[1], enabled: general.active })
    return { version: 1, revision: 0, profiles }
  }
  if (!record(value) || value.version !== 1 || !natural(value.revision)
    || !Array.isArray(value.profiles) || !value.profiles.every(isSubagentProfile) || new Set(value.profiles.map(profile => profile.id)).size !== value.profiles.length) {
    throw new Error('subagent_profiles_storage_unsupported')
  }
  return value as unknown as SubagentProfilesSnapshot
}
