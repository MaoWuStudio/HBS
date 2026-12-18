// SPDX-License-Identifier: MPL-2.0
import type {
  AssetInventoryEntry,
  AssetInventoryResult,
  AssetKind,
  AssetReference,
  AssetStoreScope,
  KnowledgePackAsset,
  McpServerAsset,
  ResolvedAgentAssetAssemblySnapshot,
  SkillAsset,
  ToolPresetAsset,
} from '../assets/assetContracts'
import { assessMcpAssetEligibility } from '../assets/mcpAssetEligibility'
import type { AgentProfile } from './agentProfiles'
import {
  resolveAgentAllowedTools,
  resolveAgentPermittedToolNames,
} from './agentProfiles'

type SupportedResolvedAsset =
  | ToolPresetAsset
  | McpServerAsset
  | SkillAsset
  | KnowledgePackAsset

export interface ResolvedAgentAssetAssembly {
  profile: AgentProfile
  toolPresets: Array<AssetInventoryEntry<ToolPresetAsset>>
  mcpServers: Array<AssetInventoryEntry<McpServerAsset>>
  runnableMcpServers: Array<AssetInventoryEntry<McpServerAsset>>
  skills: Array<AssetInventoryEntry<SkillAsset>>
  knowledgePacks: Array<AssetInventoryEntry<KnowledgePackAsset>>
  legacyToolPresetId: string | null
  snapshot: ResolvedAgentAssetAssemblySnapshot
}

type LooseAgentIdentity = {
  id?: string | null
  name?: string | null
}

function normalizeLabel(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }

  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function listReferenceIds(
  refs: AssetReference[] | undefined,
  kind: AssetKind,
): string[] {
  if (!Array.isArray(refs)) {
    return []
  }

  const seen = new Set<string>()
  const result: string[] = []

  for (const ref of refs) {
    if (ref.kind !== kind || typeof ref.id !== 'string') {
      continue
    }

    const id = ref.id.trim()
    if (!id || seen.has(id)) {
      continue
    }

    seen.add(id)
    result.push(id)
  }

  return result
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []

  for (const value of values) {
    if (typeof value !== 'string') {
      continue
    }

    const normalized = value.trim()
    if (!normalized || seen.has(normalized)) {
      continue
    }

    seen.add(normalized)
    result.push(normalized)
  }

  return result
}

function buildEffectiveEntryMap<TAsset extends SupportedResolvedAsset>(
  inventory: AssetInventoryResult,
  kind: AssetKind,
): Map<string, AssetInventoryEntry<TAsset>> {
  const byId = new Map<string, AssetInventoryEntry<TAsset>>()
  const ordered = inventory.assets
    .filter((entry) => entry.kind === kind && entry.asset.enabled)
    .sort((left, right) => {
      if (left.scope === right.scope) {
        return 0
      }
      return left.scope === 'profile' ? -1 : 1
    }) as Array<AssetInventoryEntry<TAsset>>

  for (const entry of ordered) {
    byId.set(entry.asset.id, entry)
  }

  return byId
}

function resolveEntriesByIds<TAsset extends SupportedResolvedAsset>(
  inventory: AssetInventoryResult,
  kind: AssetKind,
  ids: string[],
): {
  entries: Array<AssetInventoryEntry<TAsset>>
  unresolvedIds: string[]
  scopeById: Record<string, AssetStoreScope>
} {
  const effectiveById = buildEffectiveEntryMap<TAsset>(inventory, kind)
  const entries: Array<AssetInventoryEntry<TAsset>> = []
  const unresolvedIds: string[] = []
  const scopeById: Record<string, AssetStoreScope> = {}

  for (const id of ids) {
    const entry = effectiveById.get(id)
    if (!entry) {
      unresolvedIds.push(id)
      continue
    }

    entries.push(entry)
    scopeById[id] = entry.scope
  }

  return {
    entries,
    unresolvedIds,
    scopeById,
  }
}

export function resolveAgentProfileFromIdentity(
  profiles: AgentProfile[],
  identity: LooseAgentIdentity | null | undefined,
): AgentProfile | null {
  const targetId = normalizeLabel(identity?.id)
  const targetName = normalizeLabel(identity?.name)

  if (!targetId && !targetName) {
    return null
  }

  return profiles.find((profile) => {
    const profileId = normalizeLabel(profile.id)
    const profileName = normalizeLabel(profile.name)
    return Boolean(
      (targetId && (targetId === profileId || targetId === profileName))
      || (targetName && (targetName === profileId || targetName === profileName)),
    )
  }) ?? null
}

export function resolveSessionAgentProfile(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
): AgentProfile | null {
  const config = metadata?.agentConfig
  const identity = config && typeof config === 'object' && !Array.isArray(config)
    ? config as { id?: string; name?: string }
    : { id: typeof metadata?.agentId === 'string' ? metadata.agentId : undefined }
  return resolveAgentProfileFromIdentity(profiles, identity)
}

export function resolveAgentAssetAssembly(
  profile: AgentProfile,
  inventory: AssetInventoryResult,
  options?: {
    workspacePath?: string | null
  },
): ResolvedAgentAssetAssembly {
  const toolPresetIds = listReferenceIds(profile.toolPresetRefs, 'tool-preset')
  const mcpIds = listReferenceIds(profile.mcpRefs, 'mcp-server')
  const skillIds = listReferenceIds(profile.skillRefs, 'skill')
  const knowledgeIds = listReferenceIds(profile.knowledgeRefs, 'knowledge-pack')

  const toolPresetResolution = resolveEntriesByIds<ToolPresetAsset>(inventory, 'tool-preset', toolPresetIds)
  const mcpResolution = resolveEntriesByIds<McpServerAsset>(inventory, 'mcp-server', mcpIds)
  const skillResolution = resolveEntriesByIds<SkillAsset>(inventory, 'skill', skillIds)
  const knowledgeResolution = resolveEntriesByIds<KnowledgePackAsset>(inventory, 'knowledge-pack', knowledgeIds)

  const profilePermittedTools = resolveAgentPermittedToolNames(profile)
  const presetAllowedTools = toolPresetResolution.entries.length > 0
    ? uniqueStrings(toolPresetResolution.entries.flatMap((entry) => entry.asset.toolNames))
    : []
  const permittedTools = uniqueStrings([
    ...profilePermittedTools,
    ...resolveAgentAllowedTools(profile, presetAllowedTools),
  ])

  const workspaceConstraints = uniqueStrings(
    toolPresetResolution.entries.flatMap((entry) => entry.asset.workspaceConstraints ?? []),
  )
  const unsupportedMcpServerIds = uniqueStrings(
    mcpResolution.entries
      .filter((entry) => (
        !assessMcpAssetEligibility(entry.asset).runnable
      ))
      .map((entry) => entry.asset.id),
  )
  const runnableMcpServers = mcpResolution.entries.filter(
    (entry) => (
      assessMcpAssetEligibility(entry.asset).runnable
    ),
  )
  const mcpCapabilityHints = uniqueStrings(
    mcpResolution.entries.flatMap((entry) => entry.asset.capabilityHints ?? []),
  )

  return {
    profile,
    toolPresets: toolPresetResolution.entries,
    mcpServers: mcpResolution.entries,
    runnableMcpServers,
    skills: skillResolution.entries,
    knowledgePacks: knowledgeResolution.entries,
    legacyToolPresetId: toolPresetResolution.entries[0]?.asset.id ?? null,
    snapshot: {
      profileId: profile.id,
      profileName: profile.name,
      resolvedAt: new Date().toISOString(),
      workspacePath: options?.workspacePath ?? null,
      toolPresetRefs: toolPresetIds,
      resolvedToolPresetIds: toolPresetResolution.entries.map((entry) => entry.asset.id),
      unresolvedToolPresetIds: toolPresetResolution.unresolvedIds,
      toolPresetScopes: toolPresetResolution.scopeById,
      permittedTools,
      workspaceConstraints,
      mcpRefs: mcpIds,
      resolvedMcpServerIds: mcpResolution.entries.map((entry) => entry.asset.id),
      unresolvedMcpServerIds: mcpResolution.unresolvedIds,
      unsupportedMcpServerIds,
      mcpServerScopes: mcpResolution.scopeById,
      mcpCapabilityHints,
      skillRefs: skillIds,
      knowledgeRefs: knowledgeIds,
    },
  }
}

export function mergeAgentAssemblyIntoMetadata(
  metadata: Record<string, unknown> | null | undefined,
  assembly: ResolvedAgentAssetAssembly,
): Record<string, unknown> {
  const nextMetadata: Record<string, unknown> = {
    ...(metadata ?? {}),
  }
  const existingAgentConfig = nextMetadata.agentConfig && typeof nextMetadata.agentConfig === 'object'
    ? { ...nextMetadata.agentConfig as Record<string, unknown> }
    : {}
  delete existingAgentConfig.allowedTools
  delete existingAgentConfig.permittedTools
  delete existingAgentConfig.assetAssembly

  nextMetadata.agentConfig = {
    ...existingAgentConfig,
    permittedTools: [...assembly.snapshot.permittedTools],
    toolPresetRefs: [...assembly.snapshot.toolPresetRefs],
    skillRefs: [...assembly.snapshot.skillRefs],
    mcpRefs: [...assembly.snapshot.mcpRefs],
    knowledgeRefs: [...assembly.snapshot.knowledgeRefs],
    mcpServers: [...assembly.snapshot.resolvedMcpServerIds],
    ...(assembly.legacyToolPresetId ? { toolPreset: assembly.legacyToolPresetId } : {}),
    assetAssembly: assembly.snapshot,
  }
  nextMetadata.agentAssetAssembly = assembly.snapshot

  return nextMetadata
}
