// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { releaseSelectedToolPresetVersions } from '../../workspace/assets/selected-tool-preset-cache'
import { invalidateProfilePromptModuleIndex } from '../../assets/selected-prompt-modules'
import type { AssetScanResult } from '../../workspace/assets/asset-scanner'

const MAX_RUNTIME_ASSET_INVENTORY_CACHE_ENTRIES = 32
const MAX_PROFILE_INVENTORY_CACHE_ENTRIES = 8
const runtimeAssetInventoryCache = new BoundedLruMap<string, {
  inventory: AssetInventoryResult
  refreshedAtMs: number
}>(MAX_RUNTIME_ASSET_INVENTORY_CACHE_ENTRIES)
const profileScanCache = new BoundedLruMap<string, {
  scan: AssetScanResult
  refreshedAtMs: number
}>(MAX_PROFILE_INVENTORY_CACHE_ENTRIES)
const profileBaseInventoryCache = new BoundedLruMap<string, {
  inventory: AssetInventoryResult
  refreshedAtMs: number
}>(MAX_PROFILE_INVENTORY_CACHE_ENTRIES)
const runtimeAssetInventoryRefreshes = new Map<string, Promise<AssetInventoryResult>>()
// A composer can hand off its skill read once, without retaining a workspace lease.
const chatSkillScans = new BoundedLruMap<string, {
  workspaceId: string
  workspaceRoot: string
  pending: Promise<AssetScanResult | undefined>
  startedAt: number
}>(MAX_RUNTIME_ASSET_INVENTORY_CACHE_ENTRIES)
let runtimeAssetInventoryGeneration = 0

export const runtimeAssetCache = {
  runtimeAssetInventoryCache, runtimeAssetInventoryRefreshes, profileScanCache, profileBaseInventoryCache, chatSkillScans,
  get revision() { return runtimeAssetInventoryGeneration },
  invalidateProfile() {
    runtimeAssetInventoryGeneration += 1
    chatSkillScans.clear()
    profileScanCache.clear()
    profileBaseInventoryCache.clear()
  },
}

export function invalidateAllSessionRuntimeAssetInventories(): void {
  releaseSelectedToolPresetVersions()
  runtimeAssetCache.invalidateProfile()
  invalidateProfilePromptModuleIndex()
  runtimeAssetInventoryCache.clear()
  runtimeAssetInventoryRefreshes.clear()
}
