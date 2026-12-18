// SPDX-License-Identifier: MPL-2.0
import { lstatSync } from 'node:fs'
import path from 'node:path'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { HEADLESS_BROWSER_MCP_ID } from '@shared/browser/headlessBrowser'
import { loadConfig } from '../config/config-store'
import { getAssetDirectory, readAssetManifest } from '../assets/file-asset-store'
import { resolveLegacyAppBaseDir, resolveProfileAssetRoot } from '../workspace/local-space/local-space'

/** Saved preferences are independent of the live browser and its automation runtime. */
export function headlessBrowserPresetPath(): string {
  const profileRoot = resolveProfileAssetRoot({ config: loadConfig(['localSpace']).localSpace, legacyBaseDir: resolveLegacyAppBaseDir() })
  return path.join(getAssetDirectory({ profileRoot }, 'profile', 'mcp-server'), HEADLESS_BROWSER_MCP_ID, 'server.json')
}

export function readHeadlessBrowserPreset(): McpServerAsset | undefined {
  const file = headlessBrowserPresetPath()
  try { if (!lstatSync(file).isFile()) throw new Error('headless_browser_manifest_incompatible') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const asset = readAssetManifest(file)
  if (!asset || typeof asset !== 'object' || asset.kind !== 'mcp-server' || asset.id !== HEADLESS_BROWSER_MCP_ID
    || asset.schemaVersion !== 1 || typeof asset.enabled !== 'boolean') throw new Error('headless_browser_manifest_incompatible')
  return asset
}

export function hasHeadlessBrowserInstallationReference(installationId: string): boolean {
  try {
    const asset = readHeadlessBrowserPreset()
    if (!asset) return false
    const binding = asset.metadata?.hbsBrowserBinding as { installationId?: unknown } | undefined
    return typeof binding?.installationId !== 'string' || binding.installationId === installationId
  } catch {
    // Unknown preferences do not establish that a saved installation reference is absent.
    return true
  }
}
