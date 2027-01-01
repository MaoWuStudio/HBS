// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import * as electron from 'electron'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { hasHostMcpOAuthGrantsForServer, removeHostMcpOAuthGrantsForServer } from '../persistence/mcp-oauth-store'
import { updateInferenceEngines } from '../providers/local/model-engines'
import { revokeManagedModel } from '../providers/local/managed-models'
import { ExtensionManager } from './extension-manager'
import {
  hasMcpAuthenticationConfiguration,
  readHostMcpServerOverride,
  readMcpAuthenticationConfiguration,
  removeHostMcpServerOverride,
  removeMcpAuthenticationConfiguration,
} from '../tools/mcp/mcp-authentication-config'
import { createMcpAuthenticationBinding, mcpAuthentication } from '../tools/mcp/mcp-authentication'
import { hasHeadlessBrowserInstallationReference } from '../browser/headless-browser-preferences'
import { invalidateAllSessionRuntimeAssetInventories } from '../harness/agents/runtime-asset-cache'
import { cleanupRemovedMcpServerReferences } from '../config/mcp-reference-cleanup'
import { clearExtensionAgentSessions, hasExtensionAgentSessions } from './extension-agent-runtime'
import { capabilityStorage } from './capability-store'

function deriveConfiguredOAuthKeys(manifestPath: string, asset: Readonly<McpServerAsset>): string[] {
  const keys: string[] = []
  try {
    const auth = readMcpAuthenticationConfiguration(manifestPath, asset)
    if (auth?.type === 'oauth') {
      const binding = createMcpAuthenticationBinding(
        { ...asset, authentication: auth },
        { manifestPath, contentHash: '', scope: 'profile', processDefinitionDigest: '' },
        () => {},
      )
      if (binding) keys.push(binding.key)
    }
  } catch {
    // Unreadable or non-OAuth configuration falls back to manifest/serverId/url matching.
  }
  return keys
}

let current: { root: string; owner: ExtensionManager } | undefined

export async function shutdownExtensionLiveCalls(): Promise<void> {
  await current?.owner.shutdownLiveCalls()
}

/** All Host consumers share installation state, serialized mutations and frame grants. */
export function getExtensionManager(): ExtensionManager {
  const root = path.join(resolveAppStorageBaseDir(), 'extensions')
  if (!current || current.root !== root) {
    if (current) invalidateAllSessionRuntimeAssetInventories()
    const owner = new ExtensionManager(root, {
      has: hasMcpAuthenticationConfiguration,
      remove: removeMcpAuthenticationConfiguration,
      hasOAuth: (manifestPath, asset) => hasHostMcpOAuthGrantsForServer(
        manifestPath,
        asset.id,
        asset.url ? [asset.url] : [],
        deriveConfiguredOAuthKeys(manifestPath, asset),
      ),
      removeOAuth: (manifestPath, asset) => {
        const removed = removeHostMcpOAuthGrantsForServer(
          manifestPath,
          asset.id,
          asset.url ? [asset.url] : [],
          deriveConfiguredOAuthKeys(manifestPath, asset),
        )
        mcpAuthentication.retire(asset.id, manifestPath)
        return removed
      },
      readOverride: readHostMcpServerOverride,
      removeOverride: removeHostMcpServerOverride,
    }, (id, manifest) => {
      if (!manifest.contributes.tools?.some(tool => tool.capability === 'browserAutomationV1')) return false
      return hasHeadlessBrowserInstallationReference(id)
    })
    try {
      const electronApp = 'app' in electron ? electron.app : undefined
      const appVersion = typeof electronApp?.getVersion === 'function' ? electronApp.getVersion() : undefined
      if (appVersion && appVersion.trim()) owner.setHostVersion(appVersion.trim())
    } catch {
      // Test environments without full Electron app.getVersion keep default host version.
    }
    owner.setAgentDataCleaner(clearExtensionAgentSessions, async id => hasExtensionAgentSessions(id))
    owner.setCapabilityStorage(capabilityStorage)
    owner.onInstallationsChanged(() => {
      invalidateAllSessionRuntimeAssetInventories()
    })
    owner.onMcpComponentsChanged(async ids => {
      const { stopMcpServer } = await import('../tools/mcp/mcp-server-lifecycle')
      await Promise.all(ids.map(id => stopMcpServer(id)))
    })
    owner.onMcpServersRemoved(ids => {
      cleanupRemovedMcpServerReferences(ids)
    })
    current = { root, owner }
    const refreshEngines = () => {
      if (current?.owner === owner) updateInferenceEngines(owner.readInferenceEngines(), revokeManagedModel)
    }
    owner.onInstallationsChanged(refreshEngines)
    refreshEngines()
  }
  return current.owner
}
