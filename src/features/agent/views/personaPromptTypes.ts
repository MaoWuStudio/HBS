// SPDX-License-Identifier: MPL-2.0
import type { AssetStoreScope, PromptModuleAsset } from '@shared/assets/assetContracts'

export interface PromptModule {
  id: string
  name: string
  source: string
  status: string
  scope: string
  tokens: number
  refs: number
  updated: string
  tags: string[]
  description: string
  content: string
  asset?: PromptModuleAsset
  manifestPath?: string
  storeScope?: AssetStoreScope
}

export type PersonaImportTarget = 'asset-pool' | 'current-preset' | 'new-preset'

export type PackageReimportModuleState =
  | 'new'
  | 'safe-update'
  | 'local-conflict'
  | 'unchanged'
  | 'missing-local'
  | 'missing-update'

export interface PackageReimportModuleDetail {
  originalId: string
  finalId?: string
  state: PackageReimportModuleState
  incomingHash?: string
  baselineHash?: string
  localHash?: string
}
