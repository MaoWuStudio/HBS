// SPDX-License-Identifier: MPL-2.0
import type { AgentProfile } from '../agents/agentProfiles'
import type { PromptModuleAsset, PromptPackAsset } from './assetContracts'

export interface PersonaImportRequest {
  source: string
  profile: AgentProfile
  modules: PromptModuleAsset[]
  pack: PromptPackAsset
}

export interface PersonaImportResult {
  diagnostics?: Array<{ path: string; message: string }>
  profileId: string
  profiles: AgentProfile[]
}

export function personaImportIds(digest: string) {
  const id = `persona-import-${digest}`
  return { profile: id, pack: id, module: (index: number) => `${id}-${index}` }
}
