// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import type { AssetInventoryEntry, AssetInventoryError, AssetInventoryResult, SkillAsset } from '@shared/assets/assetContracts'
import { projectSkillEnablement, projectSkillPresentation, skillSlotsOf, type SkillPresentationState } from '@shared/assets/skillCatalog'
import { getBuiltinWritingSkillAssetEntries } from '@shared/assets/builtinWritingSkills'
import { getBuiltinLocalModelAuthorSkillAssetEntries } from '@shared/assets/builtinLocalModelAuthorSkill'
import { getBuiltinPluginAuthorSkillAssetEntries } from '@shared/assets/builtinPluginAuthorSkill'
import { getBuiltinGenerativeUiSkillAssetEntries } from '@shared/assets/builtinGenerativeUiSkill'
import { getBuiltinImageGenerationSkillAssetEntries } from '@shared/assets/builtinImageGenerationSkill'
import { getBuiltinVideoGenerationSkillAssetEntries } from '@shared/assets/builtinVideoGenerationSkill'
import { getBuiltinAudioGenerationSkillAssetEntries } from '@shared/assets/builtinAudioGenerationSkill'
import { getBuiltin3dGenerationSkillAssetEntries } from '@shared/assets/builtin3dGenerationSkill'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { readSkillEnablementState, readSkillPresentationState } from './skill-presentation-store'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'

/** One Host projection for the existing asset directory and runtime refresh. No skill body is injected here. */
export async function includeSkillPresentation(inventory: AssetInventoryResult, preview = false): Promise<AssetInventoryResult> {
  const manager = getExtensionManager()
  const [sources, bundles] = await Promise.allSettled([manager.listSkillSources(preview), manager.listSkillAssets(preview)])
  const errors = [...inventory.errors]
  const failure = (error: unknown, manifestPath: string, scope: AssetInventoryError['scope'], affectsResolution = true) => {
    const message = error instanceof Error ? error.message : String(error)
    if (!errors.some((entry) => entry.manifestPath === manifestPath && entry.message === message)) {
      errors.push({ scope, kind: 'skill', manifestPath, message, ...(!affectsResolution ? { affectsResolution: false as const } : {}) })
    }
  }
  const registryPath = path.join(resolveAppStorageBaseDir(), 'extensions', 'registry.json')
  if (sources.status === 'rejected') failure(sources.reason, registryPath, 'system')
  if (bundles.status === 'rejected') failure(bundles.reason, registryPath, 'system')
  else errors.push(...bundles.value.errors)
  const discovered = [
    ...getBuiltinWritingSkillAssetEntries(),
    ...getBuiltinPluginAuthorSkillAssetEntries(),
    ...getBuiltinLocalModelAuthorSkillAssetEntries(),
    ...getBuiltinGenerativeUiSkillAssetEntries(),
    ...getBuiltinImageGenerationSkillAssetEntries(),
    ...getBuiltinVideoGenerationSkillAssetEntries(),
    ...getBuiltin3dGenerationSkillAssetEntries(),
    ...getBuiltinAudioGenerationSkillAssetEntries(),
    ...(bundles.status === 'fulfilled' ? bundles.value.assets : []),
    ...inventory.assets,
  ]
  let enablement: Awaited<ReturnType<typeof readSkillEnablementState>> | null = null
  try { enablement = await readSkillEnablementState() }
  catch (error) { failure(error, path.join(resolveAppStorageBaseDir(), 'skill-enablement.json'), 'profile', false) }
  const assets = discovered.map((entry) => {
    if (entry.kind !== 'skill' || entry.asset.kind !== 'skill') return entry
    const projected = projectSkillEnablement(entry as AssetInventoryEntry<SkillAsset>, enablement)
    return enablement?.invalidSkillIds.has(entry.asset.id)
      ? { ...projected, availabilityError: '技能启用配置无法读取，当前可用状态未知。' }
      : projected
  })
  let state: SkillPresentationState | undefined
  const presentationPath = path.join(resolveAppStorageBaseDir(), 'skill-presentation.json')
  try {
    state = await readSkillPresentationState(preview ? [] : assets.flatMap((entry) => entry.asset.kind === 'skill' ? entry.asset.tags ?? [] : []), issue => failure(issue, presentationPath, 'profile', false))
  } catch (error) {
    failure(error, presentationPath, 'profile', false)
  }
  const result: AssetInventoryResult = {
    ...inventory,
    assets: state ? assets.map((entry) => entry.kind === 'skill' && entry.asset.kind === 'skill' ? projectSkillPresentation(entry as AssetInventoryEntry<SkillAsset>, state) : entry) : assets,
    errors,
  }
  if (state) result.skillPresentation = { state, slots: skillSlotsOf(sources.status === 'fulfilled' ? sources.value : []) }
  else delete result.skillPresentation
  return result
}
