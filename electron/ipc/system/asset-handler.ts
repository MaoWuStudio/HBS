// SPDX-License-Identifier: MPL-2.0
import { personalChannels, AGENT_MANAGEMENT_CHANGED_CHANNEL } from '@shared/contracts/agentManagement'
import { listPersonalCommands, editPersonalCommand } from '../../services/assets/personal-command-store'
import { BrowserWindow, ipcMain, shell } from 'electron'

import {
  ASSET_KINDS,
  type AssetKind,
} from '@shared/assets/assetContracts'
import { promptModuleFieldIssue } from '@shared/prompts/promptModuleManifest'
import { registerSkillPresentationHandlers } from '../agents/skill-presentation-handler'
import { registerPromptModulePresentationHandlers } from '../agents/prompt-module-presentation-handler'
import { SKILL_PRESENTATION_CHANNELS } from '@shared/assets/skillCatalog'
import { PROMPT_MODULE_PRESENTATION_CHANNELS } from '@shared/assets/promptModulePresentation'
import { PROMPT_MODULE_SOURCE_CHANNEL } from '@shared/assets/promptModuleSource'
import { readPromptModuleSourceAsync } from '../../services/assets/prompt-module-source'
import { ASSET_DOCUMENT_RESOURCE_CHANNELS } from '@shared/assets/assetDocumentResources'
import { readAssetDocumentResource, openAssetDocumentLink } from '../../services/assets/asset-document-resources'
import { getExtensionManager } from '../../services/extensions/extension-manager-instance'
import { listMcpCredentials, saveMcpCredential } from '../../services/persistence/mcp-credential-store'
import { closeMcpServerSessionConnections } from '../../services/tools/mcp/mcp-session-connections'
import { mcpAuthentication } from '../../services/tools/mcp/mcp-authentication'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'
import {
  clearAssetInventoryCache,
  readHostAssetInventory,
  writeHostAssetManifest,
  deleteHostAssetManifest,
  importHostPersonaPreset,
} from '../../services/assets/host-asset-inventory'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function registerAssetHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  const handle = <Args extends unknown[], Result>(channel: string, listener: (...args: Args) => Result) => {
    ipcMain.handle(channel, (event, ...args: Args) => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      return listener(...args)
    })
  }

  handle('mcp:credentials:list', () => listMcpCredentials())
  handle('mcp:credentials:save', async (payload: unknown) => {
    const credential = saveMcpCredential(payload)
    for (const identity of mcpAuthentication.retireCredential(credential.id)) {
      try { await closeMcpServerSessionConnections(identity.serverId, identity.manifestPath) } catch { console.warn('[MCP] Credential saved; previous connection cleanup did not finish.') }
    }
    clearAssetInventoryCache()
    return credential
  })

  handle(personalChannels.list, listPersonalCommands)
  handle(personalChannels.edit, async (raw: unknown) => {
    const item = await editPersonalCommand(raw)
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(AGENT_MANAGEMENT_CHANGED_CHANNEL, { target: 'command' })
    return item
  })
  handle('assets:list-manifests', readHostAssetInventory)
  handle('assets:chat-skills', async (input: unknown) => {
    const { listChatSkillManifests } = await import('../../services/workspace/capability-catalog')
    return listChatSkillManifests(input)
  })
  handle(PROMPT_MODULE_SOURCE_CHANNEL, readPromptModuleSourceAsync)
  const documentResourcePorts = {
    readInventory: readHostAssetInventory,
    manager: getExtensionManager,
    openPath: (absolutePath: string) => shell.openPath(absolutePath),
  }
  handle(ASSET_DOCUMENT_RESOURCE_CHANNELS.read, (payload: unknown) => readAssetDocumentResource(payload, documentResourcePorts))
  handle(ASSET_DOCUMENT_RESOURCE_CHANNELS.open, (payload: unknown) => openAssetDocumentLink(payload, documentResourcePorts))
  registerSkillPresentationHandlers({
    handle, readInventory: readHostAssetInventory, changed: () => {
      clearAssetInventoryCache()
      const win = windowGetter()
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(SKILL_PRESENTATION_CHANNELS.changed)
    },
  })
  registerPromptModulePresentationHandlers({
    handle,
    changed: () => {
      const win = windowGetter()
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(PROMPT_MODULE_PRESENTATION_CHANNELS.changed)
      }
    },
  })

  handle('assets:write-manifest', (raw: unknown) => {
    if (!isRecord(raw) || !isRecord(raw.asset) || typeof raw.asset.kind !== 'string' || !ASSET_KINDS.includes(raw.asset.kind as AssetKind)
      || typeof raw.asset.id !== 'string' || !raw.asset.id.trim()) throw new Error('asset_manifest_invalid')
    if (raw.asset.kind === 'prompt-module') {
      if (typeof raw.asset.name !== 'string' || !raw.asset.name.trim()
        || raw.asset.inlineContent !== undefined && typeof raw.asset.inlineContent !== 'string'
        || raw.asset.contentRef !== undefined && typeof raw.asset.contentRef !== 'string') throw new Error('prompt_module_manifest_invalid')
      const issue = promptModuleFieldIssue(raw.asset)
      if (issue) throw new Error(issue)
    }
    return writeHostAssetManifest(raw as Parameters<typeof writeHostAssetManifest>[0], windowGetter)
  })
  handle('assets:import-persona', importHostPersonaPreset)

  handle('assets:delete-manifest', (payload?: Parameters<typeof deleteHostAssetManifest>[0]) => deleteHostAssetManifest(payload))
}
