// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import { promptModuleFieldIssue } from '@shared/prompts/promptModuleManifest'
import { parseExtensionLocalePreference } from '@shared/i18n/core'
import { loadConfig } from '../config/config-store'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import type { PluginPromptInventory, SelectPluginPrompt } from '../extensions/extension-prompt-modules'

export function readPluginPromptModules(select?: SelectPluginPrompt, installationId?: string): PluginPromptInventory {
  const { appearance, localePreference } = loadConfig(['appearance', 'localePreference'])
  if (appearance?.customizationSafeMode) return { assets: [], errors: [] }
  const locale = !localePreference || localePreference === 'system' ? Intl.DateTimeFormat().resolvedOptions().locale
    : parseExtensionLocalePreference(localePreference)?.packId ?? localePreference
  try { return getExtensionManager().listPromptModuleAssets(locale, select, installationId) }
  catch (error) {
    return { assets: [], errors: [{ kind: 'prompt-module', scope: 'profile', manifestPath: 'extensions/registry.json', message: String(error), affectsResolution: false }] }
  }
}

export function includePluginPromptModules(inventory: AssetInventoryResult): AssetInventoryResult {
  const { assets, errors } = readPluginPromptModules()
  for (const { asset, scope, kind, manifestPath } of inventory.assets) {
    if (asset.kind !== 'prompt-module') continue
    const message = promptModuleFieldIssue(asset)
    if (message) errors.push({ assetId: asset.id, scope, kind, manifestPath, message })
  }
  if (!assets.length && !errors.length) return inventory
  return { ...inventory, assets: [...inventory.assets, ...assets], errors: [...inventory.errors, ...errors] }
}
