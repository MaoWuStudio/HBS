// SPDX-License-Identifier: MPL-2.0
import { normalizePromptModuleManifest } from '@shared/prompts/promptModuleManifest'
import type { PersonaPresetImportDraft } from '@/lib/personaPresetPackage'
import type {
  AssetInventoryEntry,
  AssetInventoryResult,
  AssetPackageAssetLink,
  AssetPackagePromptModuleSnapshot,
  AssetPackageRecord,
  PromptPackAsset,
  PromptModuleAsset,
} from '@shared/assets/assetContracts'
import type { PackageReimportModuleDetail, PackageReimportModuleState, PersonaImportTarget, PromptModule } from './personaPromptTypes'

export const packageReimportStateLabels: Record<PackageReimportModuleState, string> = {
  new: '包内新增',
  'safe-update': '可安全更新',
  'local-conflict': '本地修改冲突',
  unchanged: '未变',
  'missing-local': '可恢复缺失',
  'missing-update': '缺失且可更新',
}

export function canDeletePromptModule(module: PromptModule): boolean {
  return module.refs === 0
    && module.asset?.source !== 'official'
    && !module.manifestPath?.startsWith('builtin://')
}

export function buildPromptPackageRecords(inventory: AssetInventoryResult | null): PromptPackAsset[] {
  return (inventory?.assets ?? [])
    .filter((entry): entry is AssetInventoryEntry<PromptPackAsset> => entry.kind === 'prompt-pack')
    .map((entry) => entry.asset)
    .sort((left, right) => {
      const leftTime = Date.parse(left.updatedAt ?? left.createdAt ?? '')
      const rightTime = Date.parse(right.updatedAt ?? right.createdAt ?? '')
      return (Number.isNaN(rightTime) ? 0 : rightTime) - (Number.isNaN(leftTime) ? 0 : leftTime)
    })
}

export function summarizePackageAssetLinks(assetLinks: AssetPackageRecord['assetLinks']): AssetPackageRecord['adoptionSummary'] {
  return assetLinks.reduce((summary, link) => {
    if (link.status === 'candidate') summary.candidateCount += 1
    if (link.status === 'adopted') summary.adoptedCount += 1
    if (link.status === 'enabled') summary.enabledCount += 1
    if (link.status === 'detached') summary.detachedCount += 1
    if (link.status === 'removed') summary.removedCount += 1
    if (link.overlayState === 'modified' || link.overlayState === 'forked') summary.modifiedCount += 1
    return summary
  }, {
    candidateCount: 0,
    adoptedCount: 0,
    enabledCount: 0,
    detachedCount: 0,
    modifiedCount: 0,
    removedCount: 0,
  })
}

export function packagePromptModuleLinks(pack: PromptPackAsset) {
  return pack.assetLinks.filter((link) => link.item.kind === 'prompt-module')
}

export function packageLinkOriginalId(link: AssetPackageAssetLink): string {
  const originalId = link.metadata?.originalId
  return typeof originalId === 'string' && originalId.trim() ? originalId.trim() : link.item.id
}

export function packageModuleSnapshotForLink(
  pack: PromptPackAsset,
  link: AssetPackageAssetLink,
): AssetPackagePromptModuleSnapshot | null {
  const originalId = packageLinkOriginalId(link)
  return pack.importSnapshot?.promptModules.find((module) => module.id === originalId || module.id === link.item.id) ?? null
}

export function packageModuleForLink(link: AssetPackageAssetLink, modules: PromptModule[]): PromptModule | null {
  return modules.find((module) => module.id === link.item.id) ?? null
}

export function packagePromptModuleLinkByOriginalId(pack: PromptPackAsset | null | undefined, originalId: string): AssetPackageAssetLink | null {
  if (!pack) {
    return null
  }
  return packagePromptModuleLinks(pack).find((link) => packageLinkOriginalId(link) === originalId || link.item.id === originalId) ?? null
}

export function isPackageModuleModified(module: PromptModule, link: AssetPackageRecord['assetLinks'][number]): boolean {
  const expectedHash = link.currentHash ?? link.sourceHash
  return Boolean(expectedHash && module.asset?.contentHash && module.asset.contentHash !== expectedHash)
}

export function packageLifecycleFromLinks(links: AssetPackageAssetLink[]): PromptPackAsset['lifecycleState'] {
  const promptLinks = links.filter((link) => link.item.kind === 'prompt-module')
  const activeCount = promptLinks.filter((link) => link.status === 'adopted' || link.status === 'enabled').length
  if (!activeCount) {
    return 'candidate'
  }
  if (activeCount < promptLinks.length) {
    return 'partially-adopted'
  }
  return 'installed'
}

export function updatePromptPackageModuleLink(input: {
  pack: PromptPackAsset
  link: AssetPackageAssetLink
  finalId: string
  contentHash?: string
  status: AssetPackageAssetLink['status']
  metadata?: Record<string, unknown>
}): PromptPackAsset {
  const now = new Date().toISOString()
  const originalId = packageLinkOriginalId(input.link)
  const assetLinks = input.pack.assetLinks.map((link) => {
    if (link.item.kind !== input.link.item.kind || packageLinkOriginalId(link) !== originalId) {
      return link
    }
    return {
      ...link,
      item: {
        ...link.item,
        id: input.finalId,
      },
      status: input.status,
      overlayState: input.status === 'detached' ? 'forked' as const : 'clean' as const,
      currentHash: input.contentHash ?? link.currentHash ?? link.sourceHash,
      updatedAt: now,
      metadata: {
        ...(link.metadata ?? {}),
        originalId,
        ...(input.metadata ?? {}),
      },
    }
  })
  return {
    ...input.pack,
    lifecycleState: packageLifecycleFromLinks(assetLinks),
    assetLinks,
    adoptionSummary: summarizePackageAssetLinks(assetLinks),
    updatedAt: now,
  }
}

export function promptModuleAssetFromPackageSnapshot(input: {
  pack: PromptPackAsset
  snapshot: AssetPackagePromptModuleSnapshot
  id: string
}): PromptModuleAsset {
  const now = new Date().toISOString()
  return normalizePromptModuleManifest({
    id: input.id,
    kind: 'prompt-module',
    schemaVersion: 1,
    version: input.snapshot.version || '0.1.0',
    name: input.id === input.snapshot.id ? input.snapshot.name : `${input.snapshot.name}（导入）`,
    description: input.snapshot.description,
    source: input.snapshot.source === 'official' ? 'imported' : input.snapshot.source,
    scope: input.snapshot.scope ?? 'global',
    enabled: input.snapshot.enabled !== false,
    tags: input.snapshot.tags ?? [],
    inlineContent: input.snapshot.inlineContent ?? '',
    contentHash: input.snapshot.contentHash,
    originPackage: input.pack.id,
    tokenBudgetHint: input.snapshot.tokenBudgetHint,
    createdAt: now,
    updatedAt: now,
    metadata: {
      ...(input.snapshot.metadata ?? {}),
      restoredFromPackageSnapshot: input.pack.id,
      restoredFromModuleId: input.snapshot.id,
      restoredAt: now,
    },
  }, now)
}

export function buildPackageReimportSummary(
  draft: PersonaPresetImportDraft,
  modules: PromptModule[],
  packages: PromptPackAsset[],
) {
  const existingPack = packages.find((pack) => pack.id === draft.packageId)
    ?? packages.find((pack) => pack.name === draft.packageName && pack.sourceFormat === draft.sourceFormat)
  if (!existingPack) {
    return null
  }

  const modulesById = new Map(modules.map((module) => [module.id, module]))
  const moduleDetails: PackageReimportModuleDetail[] = []
  let added = 0
  let changed = 0
  let locallyModified = 0
  let safeUpdate = 0
  let unchanged = 0
  for (const incoming of draft.promptModules) {
    const link = packagePromptModuleLinks(existingPack).find((item) => packageLinkOriginalId(item) === incoming.id || item.item.id === incoming.id)
    const module = link ? modulesById.get(link.item.id) : modulesById.get(incoming.id)
    const baselineHash = link?.sourceHash ?? link?.currentHash
    const incomingHash = incoming.contentHash
    const localHash = module?.asset?.contentHash
    const upstreamChanged = Boolean(incomingHash && baselineHash && incomingHash !== baselineHash)

    if (!link && !module) {
      added += 1
      moduleDetails.push({
        originalId: incoming.id,
        state: 'new',
        incomingHash,
      })
      continue
    }

    if (link && !module) {
      if (upstreamChanged) {
        changed += 1
      }
      moduleDetails.push({
        originalId: incoming.id,
        finalId: link.item.id,
        state: upstreamChanged ? 'missing-update' : 'missing-local',
        incomingHash,
        baselineHash,
      })
      continue
    }

    const modified = Boolean(module && baselineHash && localHash && localHash !== baselineHash)
    if (modified) {
      if (upstreamChanged) {
        changed += 1
      }
      locallyModified += 1
      moduleDetails.push({
        originalId: incoming.id,
        finalId: module?.id,
        state: 'local-conflict',
        incomingHash,
        baselineHash,
        localHash,
      })
      continue
    }

    if (upstreamChanged) {
      changed += 1
      if (module) {
        safeUpdate += 1
      }
      moduleDetails.push({
        originalId: incoming.id,
        finalId: module?.id,
        state: 'safe-update',
        incomingHash,
        baselineHash,
        localHash,
      })
      continue
    }

    unchanged += 1
    moduleDetails.push({
      originalId: incoming.id,
      finalId: module?.id ?? link?.item.id,
      state: 'unchanged',
      incomingHash,
      baselineHash,
      localHash,
    })
  }

  return {
    pack: existingPack,
    added,
    changed,
    locallyModified,
    safeUpdate,
    unchanged,
    modules: moduleDetails,
  }
}

export function getPromptPackageDeletePreview(pack: PromptPackAsset, modules: PromptModule[]) {
  const modulesById = new Map(modules.map((module) => [module.id, module]))
  const moduleLinks = packagePromptModuleLinks(pack)
  const matched = moduleLinks
    .map((link) => {
      const module = modulesById.get(link.item.id)
      return module ? { link, module, modified: isPackageModuleModified(module, link) } : null
    })
    .filter((item): item is { link: AssetPackageRecord['assetLinks'][number]; module: PromptModule; modified: boolean } => Boolean(item))
  const removable = matched.filter(({ module, modified }) => canDeletePromptModule(module) && !modified)
  const preserved = matched.filter(({ module, modified }) => !canDeletePromptModule(module) || modified)
  return {
    totalModuleLinks: moduleLinks.length,
    missingModuleCount: Math.max(0, moduleLinks.length - matched.length),
    removable,
    preserved,
    modifiedCount: matched.filter((item) => item.modified).length,
    referencedCount: matched.filter((item) => item.module.refs > 0).length,
  }
}

function disabledProfileModuleIds(profile: PersonaPresetImportDraft['agentProfile'] | undefined): string[] {
  return (profile?.disabledPromptModuleRefs ?? [])
    .filter((ref) => ref.kind === 'prompt-module')
    .map((ref) => ref.id)
}

export function buildImportedPromptPackRecord(input: {
  draft: PersonaPresetImportDraft
  target: PersonaImportTarget
  selectedOriginalIds: Set<string>
  moduleIdMap: Map<string, string>
  importedProfileId?: string | null
  importedModuleIds: string[]
  existingPackage?: PromptPackAsset | null
}): PromptPackAsset {
  const now = new Date().toISOString()
  const selectedDisabledIds = new Set(disabledProfileModuleIds(input.draft.agentProfile))
  const importedModuleIdSet = new Set(input.importedModuleIds)
  const assetLinks = input.draft.packageRecord.assetLinks.map((link) => {
    if (link.item.kind === 'prompt-module') {
      const originalId = link.item.id
      const finalId = input.moduleIdMap.get(originalId)
      const selected = input.selectedOriginalIds.has(originalId) && Boolean(finalId)
      const enabled = selected && input.target !== 'asset-pool' && !selectedDisabledIds.has(originalId)
      const existingLink = packagePromptModuleLinkByOriginalId(input.existingPackage, originalId)
      if (!selected && existingLink) {
        return existingLink
      }
      return {
        ...link,
        item: {
          ...link.item,
          id: finalId ?? originalId,
        },
        status: selected ? (enabled ? 'enabled' as const : 'adopted' as const) : link.status,
        overlayState: selected ? 'clean' as const : link.overlayState,
        currentHash: selected ? (link.currentHash ?? link.sourceHash) : link.currentHash,
        updatedAt: selected ? now : link.updatedAt,
        metadata: {
          ...(existingLink?.metadata ?? {}),
          ...(link.metadata ?? {}),
          ...(finalId && finalId !== originalId ? { originalId } : {}),
          ...(selected ? { importTarget: input.target } : {}),
        },
      }
    }
    if (link.item.kind === 'agent-profile' && input.importedProfileId) {
      return {
        ...link,
        item: {
          ...link.item,
          id: input.importedProfileId,
        },
        status: 'enabled' as const,
        updatedAt: now,
        metadata: {
          ...(link.metadata ?? {}),
          originalId: link.item.id,
          importTarget: input.target,
        },
      }
    }
    return link
  })
  const totalPromptModules = input.draft.promptModules.length
  const selectedPromptModules = input.importedModuleIds.length
  const lifecycleState: PromptPackAsset['lifecycleState'] = selectedPromptModules === 0
    ? 'candidate'
    : selectedPromptModules < totalPromptModules
      ? 'partially-adopted'
      : input.target === 'new-preset'
        ? 'adopted'
        : 'installed'

  return {
    ...input.draft.packageRecord,
    kind: 'prompt-pack',
    scope: 'global',
    enabled: true,
    lifecycleState,
    assetLinks,
    adoptionSummary: summarizePackageAssetLinks(assetLinks),
    metadata: {
      ...(input.draft.packageRecord.metadata ?? {}),
      lastImportTarget: input.target,
      selectedPromptModuleCount: selectedPromptModules,
      totalPromptModuleCount: totalPromptModules,
      importedPromptModuleIds: [...importedModuleIdSet],
      importedAt: now,
    },
  }
}

export function packageReimportStateTone(value: PackageReimportModuleState): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (value === 'new' || value === 'safe-update' || value === 'missing-local' || value === 'missing-update') return 'success'
  if (value === 'local-conflict') return 'warning'
  if (value === 'unchanged') return 'info'
  return 'neutral'
}
