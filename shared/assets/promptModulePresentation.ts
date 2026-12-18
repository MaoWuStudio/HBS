// SPDX-License-Identifier: MPL-2.0
import type { AgentProfile } from '../agents/agentProfiles'
import type { AssetInventoryEntry, PromptModuleAsset } from './assetContracts'

export interface PromptModuleTag {
  id: string
  name: string
  deleted?: boolean
}

export interface PromptModulePresentationOverride {
  tags?: string[]
}

export interface PromptModulePresentationState {
  schemaVersion: 1
  tags: PromptModuleTag[]
  moduleOverrides: Record<string, PromptModulePresentationOverride>
}

export type PromptModulePresentationMutation =
  | { action: 'create-tag'; name: string }
  | { action: 'rename-tag'; tagId: string; name: string }
  | { action: 'delete-tag'; tagId: string }
  | { action: 'set-module-tags'; moduleId: string; tags: string[] }

export const PROMPT_MODULE_PRESENTATION_CHANNELS = {
  read: 'assets:prompt-module-presentation:read',
  update: 'assets:prompt-module-presentation:update',
  changed: 'assets:prompt-module-presentation:changed',
} as const

export interface PromptModulePresentationApi {
  readPromptModulePresentation(): Promise<PromptModulePresentationState>
  updatePromptModulePresentation(input: {
    mutation: PromptModulePresentationMutation
  }): Promise<PromptModulePresentationState>
  onPromptModulePresentationChanged(listener: () => void): () => void
}

export function defaultPromptModulePresentationState(): PromptModulePresentationState {
  return {
    schemaVersion: 1,
    tags: [],
    moduleOverrides: {},
  }
}

export function isUserProfilePromptModuleEntry(
  entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined,
): boolean {
  return entry?.manifestPath === 'config://user-profile'
}

export function isOfficialPromptModuleEntry(
  entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined,
): boolean {
  if (!entry || isUserProfilePromptModuleEntry(entry)) return false
  return (
    entry.scope === 'system'
    || entry.asset.source === 'official'
    || entry.manifestPath.startsWith('builtin://')
  )
}

export function canonicalBuiltinPromptModuleId(
  entry: AssetInventoryEntry<PromptModuleAsset> | null | undefined,
): string | null {
  if (!entry || !isOfficialPromptModuleEntry(entry)) return null
  const metaId = entry.asset.metadata?.builtinDefaultModuleId
  if (typeof metaId === 'string' && metaId.trim()) {
    return metaId.trim()
  }
  return entry.asset.id
}

export function resolvePromptModuleTagIds(
  entry: AssetInventoryEntry<PromptModuleAsset>,
  state: PromptModulePresentationState | null | undefined,
): string[] {
  if (!state) return []
  const activeTagIds = new Set(
    state.tags.filter((tag) => !tag.deleted).map((tag) => tag.id),
  )
  if (activeTagIds.size === 0) return []
  const direct = Object.hasOwn(state.moduleOverrides, entry.asset.id)
    ? state.moduleOverrides[entry.asset.id]?.tags
    : undefined
  const canonicalId = canonicalBuiltinPromptModuleId(entry)
  const fallback = direct === undefined && canonicalId && Object.hasOwn(state.moduleOverrides, canonicalId)
    ? state.moduleOverrides[canonicalId]?.tags
    : undefined
  const rawIds = direct ?? fallback ?? []
  return rawIds.filter((id) => activeTagIds.has(id))
}

function officialEntryRank(entry: AssetInventoryEntry<PromptModuleAsset>): number {
  const versionMeta = entry.asset.metadata?.agentDefaultsVersion
  const defaultsVersion = typeof versionMeta === 'number' && Number.isFinite(versionMeta) ? versionMeta : 0
  const scopeBonus = entry.scope === 'system' ? 0.5 : 0
  return defaultsVersion + scopeBonus
}

const RETIRED_BUILTIN_MODULE_IDS = new Set(['long-document-grounding'])

/**
 * Deduplicates unreferenced historical materialized copies of official builtin modules
 * and hides retired unreferenced official builtins while keeping every referenced,
 * local, imported, community, and user-profile module intact.
 */
export function filterVisiblePromptModuleLibraryEntries(
  entries: readonly AssetInventoryEntry<PromptModuleAsset>[],
  profiles: readonly AgentProfile[],
): AssetInventoryEntry<PromptModuleAsset>[] {
  const referencedIds = new Set<string>()
  for (const profile of profiles) {
    for (const ref of profile.promptModuleRefs ?? []) {
      if (ref.kind === 'prompt-module') referencedIds.add(ref.id)
    }
    for (const ref of profile.disabledPromptModuleRefs ?? []) {
      if (ref.kind === 'prompt-module') referencedIds.add(ref.id)
    }
  }

  const officialGroups = new Map<string, AssetInventoryEntry<PromptModuleAsset>[]>()
  for (const entry of entries) {
    const canonicalId = canonicalBuiltinPromptModuleId(entry)
    if (!canonicalId) continue
    const list = officialGroups.get(canonicalId) ?? []
    list.push(entry)
    officialGroups.set(canonicalId, list)
  }

  const keptOfficialAssetIds = new Set<string>()
  for (const [canonicalId, group] of officialGroups) {
    const referencedInGroup = group.filter((entry) => referencedIds.has(entry.asset.id))
    if (referencedInGroup.length > 0) {
      for (const entry of referencedInGroup) {
        keptOfficialAssetIds.add(entry.asset.id)
      }
      continue
    }
    if (RETIRED_BUILTIN_MODULE_IDS.has(canonicalId)) {
      continue
    }
    let best = group[0]!
    for (const candidate of group.slice(1)) {
      const diff = officialEntryRank(candidate) - officialEntryRank(best)
      if (diff > 0 || (diff === 0 && candidate.asset.id.localeCompare(best.asset.id) > 0)) {
        best = candidate
      }
    }
    keptOfficialAssetIds.add(best.asset.id)
  }

  return entries.filter((entry) => {
    if (referencedIds.has(entry.asset.id)) return true
    if (!isOfficialPromptModuleEntry(entry)) return true
    return keptOfficialAssetIds.has(entry.asset.id)
  })
}
