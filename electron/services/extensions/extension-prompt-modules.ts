// SPDX-License-Identifier: MPL-2.0
import type { HbsPluginPromptModule } from '@hongbaoshu/frontend-api/plugin'
import type { AssetInventoryEntry, AssetInventoryError, PromptModuleAsset } from '@shared/assets/assetContracts'
import type { ExtensionDiagnostic, ExtensionManifestV1 } from '@shared/extensions/extensionContracts'
import { resolveExtensionLocaleBundle } from '@shared/extensions/extensionLocalization'
import { computePromptModuleContentHash } from '@shared/prompts/promptModuleManifest'
import { isMissingExtensionFile, openExtensionFile, readExtensionFileSync } from './extension-files'

export function pluginPromptModuleId(installationId: string, localId: string): string {
  return `plugin-prompt:${installationId}:${localId}`
}

function decodeBody(bytes: Uint8Array): string {
  const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (!body.trim() || body.includes('\0')) throw new Error('Prompt module must contain Markdown text.')
  return body
}

export async function validatePackagePromptModules(root: string, modules: readonly HbsPluginPromptModule[], diagnostics: ExtensionDiagnostic[]) {
  const valid = []
  for (const module of modules) {
    try {
      const { handle } = await openExtensionFile(root, module.path)
      try { decodeBody(await handle.readFile()) } finally { await handle.close() }
      valid.push(module)
    } catch (error) {
      diagnostics.push({ component: `promptModules:${module.id}`, severity: 'warning',
        code: isMissingExtensionFile(error) ? 'not_found' : 'invalid_manifest', message: String(error) })
    }
  }
  return valid
}

export interface PluginPromptInventory {
  assets: AssetInventoryEntry<PromptModuleAsset>[]
  errors: Array<AssetInventoryError & { assetId?: string }>
}
export type SelectPluginPrompt = (id: string, module: HbsPluginPromptModule) => boolean

/** Listing projects declarations. A targeted read captures the exact installed body. */
export function collectPackagePromptModules(result: PluginPromptInventory, root: string, extensionId: string,
  manifest: ExtensionManifestV1, locale: string, select?: SelectPluginPrompt) {
  const messages = resolveExtensionLocaleBundle(manifest.i18n, locale)
  for (const module of manifest.contributes.promptModules ?? []) {
    const id = pluginPromptModuleId(extensionId, module.id)
    if (select && !select(id, module)) continue
    const manifestPath = `plugin-prompt://${extensionId}/${module.path}`
    try {
      const asset: PromptModuleAsset = {
        kind: 'prompt-module', schemaVersion: 1, id, name: messages?.[`promptModules.${module.id}.name`]?.trim() || module.name,
        description: messages?.[`promptModules.${module.id}.description`]?.trim() || module.description,
        version: manifest.version, scope: 'global', source: 'imported', originPackage: manifest.id, enabled: true,
        metadata: { readonly: true, extensionId, extensionName: manifest.name, localId: module.id, defaultEnabled: module.defaultEnabled ?? true },
        ...(module.tags && { tags: [...module.tags] }), ...(module.modelMatchers && { modelMatchers: [...module.modelMatchers] }),
        ...(module.activationScope && { activationScope: module.activationScope }),
        ...(module.sceneMatchers && { sceneMatchers: [...module.sceneMatchers] }),
        ...(module.tagMatchers && { tagMatchers: [...module.tagMatchers] }),
        ...(module.samplingParameters && { samplingParameters: { ...module.samplingParameters } }),
        ...(module.disabledPromptBlockIds && { disabledPromptBlockIds: [...module.disabledPromptBlockIds] }),
        contentRef: module.path,
      }
      if (select) {
        asset.inlineContent = decodeBody(readExtensionFileSync(root, module.path))
        asset.contentHash = computePromptModuleContentHash(asset)
      }
      result.assets.push({ scope: 'profile', kind: 'prompt-module', manifestPath, asset })
    } catch (error) {
      result.errors.push({ kind: 'prompt-module', scope: 'profile', manifestPath, assetId: id, message: String(error) })
    }
  }
}
