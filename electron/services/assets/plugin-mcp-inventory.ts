// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { projectMcpAssetForRenderer } from './mcp-asset-credentials'
import { projectHeadlessBrowserMcpInventorySource } from '../browser/headless-browser-mcp'

/** Installation state is projected afresh even when the ordinary file inventory is cached. */
export async function includePluginMcpAssets(inventory: AssetInventoryResult, preview = false): Promise<AssetInventoryResult> {
  const retained = inventory.assets.map(entry => entry.asset.kind === 'mcp-server'
    ? { ...entry, asset: projectHeadlessBrowserMcpInventorySource(entry.asset) } : entry)
  try {
    const { assets, errors } = await getExtensionManager().listMcpAssets(preview)
    return { ...inventory, assets: [...retained, ...assets.map(entry => ({ ...entry, asset: projectMcpAssetForRenderer(projectHeadlessBrowserMcpInventorySource(entry.asset)) }))], errors: [...inventory.errors, ...errors] }
  } catch (error) {
    return { ...inventory, assets: retained, errors: [...inventory.errors, { scope: 'profile', kind: 'mcp-server', manifestPath: 'extensions/registry.json', message: String(error) }] }
  }
}
