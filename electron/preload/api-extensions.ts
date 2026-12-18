// SPDX-License-Identifier: MPL-2.0

import type * as Electron from 'electron'
import { IPC_CACHE_TTL_MS, type PreloadBridgeContext } from './preload-ipc-cache'
import { EXTENSION_CHANNELS, type ExtensionsApi, type ExtensionsSnapshot } from '@shared/extensions/extensionContracts'
import { BUILTIN_MODULE_CHANNELS, type BuiltinModulesApi, type BuiltinModulesSnapshot } from '@shared/extensions/builtinModules'
import type { McpCredentialSummary, McpCredentialWrite, McpEnvClassification } from '@shared/extensions/mcpCredentials'
import type { AssetInventoryEntry, AssetInventoryResult, AssetKind, AssetManifest, AssetStoreScope } from '@shared/assets/assetContracts'
import type { PersonaImportRequest, PersonaImportResult } from '@shared/assets/personaImport'
import { SKILL_PRESENTATION_CHANNELS, type SkillPresentationApi } from '@shared/assets/skillCatalog'
import { PROMPT_MODULE_PRESENTATION_CHANNELS, type PromptModulePresentationApi } from '@shared/assets/promptModulePresentation'
import { PROMPT_MODULE_SOURCE_CHANNEL, type PromptModuleSourceApi } from '@shared/assets/promptModuleSource'
import { ASSET_DOCUMENT_RESOURCE_CHANNELS, type AssetDocumentResourceApi } from '@shared/assets/assetDocumentResources'
import type { McpServerInspectionResult, McpServerLifecycleResult, McpServerRuntimeSnapshot, McpServerRuntimeUpdate, McpTrustedRuntimeProjection } from '@shared/extensions/mcp'

export function createExtensionsPreloadApi({ ipcRenderer, webUtils, cachedInvoke, clearCachedInvokes }: PreloadBridgeContext) {
  const skillPresentationApi: SkillPresentationApi = {
    updateSkillPresentation: async (input) => {
      const result: AssetInventoryResult = await ipcRenderer.invoke(SKILL_PRESENTATION_CHANNELS.update, input)
      clearCachedInvokes('assets:list-manifests')
      return result
    },
    onSkillPresentationChanged: (listener) => {
      const handler = () => listener()
      ipcRenderer.on(SKILL_PRESENTATION_CHANNELS.changed, handler)
      return () => { ipcRenderer.removeListener(SKILL_PRESENTATION_CHANNELS.changed, handler) }
    },
  }

  const promptModulePresentationApi: PromptModulePresentationApi = {
    readPromptModulePresentation: () =>
      ipcRenderer.invoke(PROMPT_MODULE_PRESENTATION_CHANNELS.read),
    updatePromptModulePresentation: (input) =>
      ipcRenderer.invoke(PROMPT_MODULE_PRESENTATION_CHANNELS.update, input),
    onPromptModulePresentationChanged: (listener) => {
      const handler = () => listener()
      ipcRenderer.on(PROMPT_MODULE_PRESENTATION_CHANNELS.changed, handler)
      return () => {
        ipcRenderer.removeListener(PROMPT_MODULE_PRESENTATION_CHANNELS.changed, handler)
      }
    },
  }

  const promptModuleSourceApi: PromptModuleSourceApi = {
    readPromptModuleSource: (input) => ipcRenderer.invoke(PROMPT_MODULE_SOURCE_CHANNEL, input),
  }

  const assetDocumentResourceApi: AssetDocumentResourceApi = {
    readAssetDocumentResource: (input) => ipcRenderer.invoke(ASSET_DOCUMENT_RESOURCE_CHANNELS.read, input),
    openAssetDocumentLink: (input) => ipcRenderer.invoke(ASSET_DOCUMENT_RESOURCE_CHANNELS.open, input),
  }

  const builtinModulesApi: BuiltinModulesApi = {
    builtinModulesRead: () => ipcRenderer.invoke(BUILTIN_MODULE_CHANNELS.read),
    builtinModulesSetEnabled: (input) => ipcRenderer.invoke(BUILTIN_MODULE_CHANNELS.setEnabled, input),
    onBuiltinModulesChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: BuiltinModulesSnapshot) => listener(snapshot)
      ipcRenderer.on(BUILTIN_MODULE_CHANNELS.changed, handler)
      return () => ipcRenderer.removeListener(BUILTIN_MODULE_CHANNELS.changed, handler)
    },
  }

  const extensionsApi: ExtensionsApi = {
    secretaryIntent: input => ipcRenderer.invoke(EXTENSION_CHANNELS.secretaryIntent, input),
    onSecretaryEvent: listener => {
      const handle = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value)
      ipcRenderer.on(EXTENSION_CHANNELS.secretaryEvent, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.secretaryEvent, handle)
    },
    onExtensionsPopoverSafeMode: listener => {
      const handle = (_event: Electron.IpcRendererEvent, documentUrl: string) => listener(documentUrl)
      ipcRenderer.on(EXTENSION_CHANNELS.popoverSafeMode, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.popoverSafeMode, handle)
    },
      extensionsGrantDroppedFileLeases: ({ files, ...target }) => ipcRenderer.invoke(EXTENSION_CHANNELS.grantDroppedFileLeases,
        { ...target, paths: files.map(file => webUtils!.getPathForFile(file)) }),
      extensionsAdvancedRequest: input => ipcRenderer.invoke(EXTENSION_CHANNELS.advancedRequest, input),
      extensionsWorkbenchRequest: input => ipcRenderer.invoke(EXTENSION_CHANNELS.workbenchRequest, input),
      onExtensionsWorkbenchChanged: listener => {
        const handle = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value)
        ipcRenderer.on(EXTENSION_CHANNELS.workbenchChanged, handle)
        return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.workbenchChanged, handle)
      },
    extensionsDocumentsRequest: input => ipcRenderer.invoke(EXTENSION_CHANNELS.documentsRequest, input),
    extensionsFinishClose: input => ipcRenderer.invoke(EXTENSION_CHANNELS.finishClose, input),
    onExtensionsNotice: listener => {
      const handle = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value)
      ipcRenderer.on(EXTENSION_CHANNELS.notice, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.notice, handle)
    },
    onExtensionsPrepareClose: listener => {
      const handle = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value)
      ipcRenderer.on(EXTENSION_CHANNELS.prepareClose, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.prepareClose, handle)
    },
    onBackgroundTasksChanged(listener) {
      const handle = () => listener()
      ipcRenderer.on(EXTENSION_CHANNELS.backgroundTasksChanged, handle)
      return () => { ipcRenderer.removeListener(EXTENSION_CHANNELS.backgroundTasksChanged, handle) }
    },
    extensionsBusinessCapabilities: input => ipcRenderer.invoke(EXTENSION_CHANNELS.businessCapabilities, input),
    extensionsPersonalAutomation: input => ipcRenderer.invoke(EXTENSION_CHANNELS.personalAutomation, input),
    extensionsBackgroundTasks: input => ipcRenderer.invoke(EXTENSION_CHANNELS.backgroundTasks, input),
    extensionsList: () => ipcRenderer.invoke(EXTENSION_CHANNELS.list),
    extensionsInstallFromSource: (source, options) =>
      ipcRenderer.invoke(EXTENSION_CHANNELS.installFromSource, options?.plugin || options?.catalogId ? { source, plugin: options.plugin, catalogId: options.catalogId } : source),
    extensionsInstallCatalogMcp: catalogId =>
      ipcRenderer.invoke(EXTENSION_CHANNELS.installCatalogMcp, { catalogId }),
    extensionsConfigureChromeDevtoolsMcp: input =>
      ipcRenderer.invoke(EXTENSION_CHANNELS.configureChromeDevtoolsMcp, input),
    extensionsUpdateFromSource: input => ipcRenderer.invoke(EXTENSION_CHANNELS.updateFromSource, input),
    extensionsCheckRemoteUpdate: input => ipcRenderer.invoke(EXTENSION_CHANNELS.checkRemoteUpdate, input),
    extensionsSetUpdatePreferences: input => ipcRenderer.invoke(EXTENSION_CHANNELS.setUpdatePreferences, input),
    extensionsMarketplaceRead: () => ipcRenderer.invoke(EXTENSION_CHANNELS.marketplaceRead),
    extensionsMarketplacePreferences: input => ipcRenderer.invoke(EXTENSION_CHANNELS.marketplacePreferences, input),
    extensionsMarketplaceBind: input => ipcRenderer.invoke(EXTENSION_CHANNELS.marketplaceBind, input),
    extensionsMarketplaceRepair: input => ipcRenderer.invoke(EXTENSION_CHANNELS.marketplaceRepair, input),
    extensionsMarketplaceRefresh: () => ipcRenderer.invoke(EXTENSION_CHANNELS.marketplaceRefresh),
    onExtensionsMarketplaceChanged: listener => {
      const handle = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) => listener(snapshot)
      ipcRenderer.on(EXTENSION_CHANNELS.marketplaceChanged, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.marketplaceChanged, handle)
    },
    extensionsRemoteUpdatesRead: () => ipcRenderer.invoke(EXTENSION_CHANNELS.remoteUpdatesRead),
    extensionsRemoteUpdatesCheckAll: () => ipcRenderer.invoke(EXTENSION_CHANNELS.remoteUpdatesCheckAll),
    onExtensionsRemoteUpdatesChanged: listener => {
      const handle = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) => listener(snapshot)
      ipcRenderer.on(EXTENSION_CHANNELS.remoteUpdatesChanged, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.remoteUpdatesChanged, handle)
    },
    extensionsInstallFromPicker: () => ipcRenderer.invoke(EXTENSION_CHANNELS.installFromPicker),
    extensionsInstallFromDroppedFile: (file: File) => {
      const localPath = typeof webUtils?.getPathForFile === 'function' ? webUtils.getPathForFile(file).trim() : ''
      return ipcRenderer.invoke(EXTENSION_CHANNELS.installFromDroppedPath, { path: localPath })
    },
    extensionsUpdateFromPicker: input => ipcRenderer.invoke(EXTENSION_CHANNELS.updateFromPicker, input),
    extensionsAssociateSourceFromPicker: input => ipcRenderer.invoke(EXTENSION_CHANNELS.associateSourceFromPicker, input),
    extensionsOpenSourceDirectory: input => ipcRenderer.invoke(EXTENSION_CHANNELS.openSourceDirectory, input),
    extensionsSetEnabled: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.setEnabled, input),
    extensionsUninstall: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.uninstall, input),
    extensionsClearData: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.clearData, input),
    extensionsReadAppDocument: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.readAppDocument, input),
    extensionsCloseAppDocument: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.closeAppDocument, input),
    extensionsReadContextPolicy: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.readContextPolicy, input),
    extensionsUpdateContextPolicy: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.updateContextPolicy, input),
    extensionsUpdateSetting: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.updateSetting, input),
    extensionsSetHookTrust: input => ipcRenderer.invoke(EXTENSION_CHANNELS.setHookTrust, input),
    extensionsReadDoc: input => ipcRenderer.invoke(EXTENSION_CHANNELS.readDoc, input),
    extensionsReadAppState: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.readAppState, input),
    extensionsWriteAppState: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.writeAppState, input),
    onExtensionsAppStateChanged: (listener) => {
      const handle = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event)
      ipcRenderer.on(EXTENSION_CHANNELS.appStateChanged, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.appStateChanged, handle)
    },
    extensionsReadShellCustomization: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.readShellCustomization, input),
    extensionsUpdateShellCustomization: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.updateShellCustomization, input),
    extensionsReadLanguagePack: (input) => ipcRenderer.invoke(EXTENSION_CHANNELS.readLanguagePack, input),
    onExtensionsShellCustomizationChanged: (listener) => {
      const handle = (_event: Electron.IpcRendererEvent, event: Parameters<typeof listener>[0]) => listener(event)
      ipcRenderer.on(EXTENSION_CHANNELS.shellCustomizationChanged, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.shellCustomizationChanged, handle)
    },
    onExtensionsChanged: (listener) => {
      const handle = (_event: Electron.IpcRendererEvent, snapshot: ExtensionsSnapshot) => listener(snapshot)
      ipcRenderer.on(EXTENSION_CHANNELS.changed, handle)
      return () => ipcRenderer.removeListener(EXTENSION_CHANNELS.changed, handle)
    },
  }

  return {
    ...skillPresentationApi,
    ...promptModulePresentationApi,
    ...promptModuleSourceApi,
    ...assetDocumentResourceApi,
    ...builtinModulesApi,
    ...extensionsApi,
    listChatSkillManifests: (params: { workspacePath?: string | null; sessionId?: string | null }): Promise<AssetInventoryResult> =>
      ipcRenderer.invoke('assets:chat-skills', params),
    listAssetManifests: (params?: {
    kinds?: AssetKind[]
    workspacePath?: string | null
    sessionId?: string | null
  }): Promise<AssetInventoryResult> =>
    cachedInvoke('assets:list-manifests', IPC_CACHE_TTL_MS.assetInventory, params ?? {}),
    listMcpCredentials: (): Promise<McpCredentialSummary[]> =>
    ipcRenderer.invoke('mcp:credentials:list'),
    saveMcpCredential: (params: McpCredentialWrite): Promise<McpCredentialSummary> =>
    (ipcRenderer.invoke('mcp:credentials:save', params) as Promise<McpCredentialSummary>).then((entry) => {
      clearCachedInvokes('assets:list-manifests')
      return entry
    }),
    writeAssetManifest: (params: {
    scope?: AssetStoreScope
    workspacePath?: string | null
    asset: AssetManifest
    files?: Record<string, string>
    mcpEnvClassifications?: Record<string, McpEnvClassification>
  }): Promise<AssetInventoryEntry> =>
    (ipcRenderer.invoke('assets:write-manifest', params) as Promise<AssetInventoryEntry>).then((entry) => {
      clearCachedInvokes('assets:list-manifests')
      return entry
    }),
    importPersonaPreset: (input: PersonaImportRequest): Promise<PersonaImportResult> =>
    (ipcRenderer.invoke('assets:import-persona', input) as Promise<PersonaImportResult>).finally(() => {
      // A failed import may have committed some of its deterministically named assets.
      clearCachedInvokes('assets:list-manifests')
      clearCachedInvokes('config:agent-profiles:load')
    }),
    deleteAssetManifest: (params: {
    scope?: AssetStoreScope
    workspacePath?: string | null
    kind: AssetKind
    id: string
  }): Promise<{ scope: AssetStoreScope; kind: AssetKind; manifestPath: string; deleted: boolean }> =>
    (ipcRenderer.invoke('assets:delete-manifest', params) as Promise<{
      scope: AssetStoreScope
      kind: AssetKind
      manifestPath: string
      deleted: boolean
    }>).then((result) => {
      clearCachedInvokes('assets:list-manifests')
      return result
    }),
    composerMcp: (params: import('@shared/extensions/composerMcp').ComposerMcpQuery): Promise<import('@shared/extensions/composerMcp').ComposerMcpResult> =>
      ipcRenderer.invoke('mcp:composer', params),
    inspectMcpServer: (params: {
    serverId: string
    workspacePath?: string | null
    discoverCapabilities?: boolean
  }): Promise<McpServerInspectionResult> =>
    ipcRenderer.invoke('mcp:inspect-server', params),
    startMcpServer: (params: {
    serverId: string
    workspacePath?: string | null
    discoverCapabilities?: boolean
    timeoutMs?: number
  }): Promise<McpServerLifecycleResult> =>
    (ipcRenderer.invoke('mcp:start-server', params) as Promise<McpServerLifecycleResult>).then((result) => {
      clearCachedInvokes('mcp:list-server-runtimes')
      return result
    }),
    stopMcpServer: (params: {
    serverId: string
    workspacePath?: string | null
    runtimeInstanceId?: string
  }): Promise<McpServerLifecycleResult> =>
    (ipcRenderer.invoke('mcp:stop-server', params) as Promise<McpServerLifecycleResult>).then((result) => {
      clearCachedInvokes('mcp:list-server-runtimes')
      return result
    }),
    restartMcpServer: (params: {
    serverId: string
    workspacePath?: string | null
    discoverCapabilities?: boolean
    timeoutMs?: number
  }): Promise<McpServerLifecycleResult> =>
    (ipcRenderer.invoke('mcp:restart-server', params) as Promise<McpServerLifecycleResult>).then((result) => {
      clearCachedInvokes('mcp:list-server-runtimes')
      return result
    }),
    healthCheckMcpServer: (params: {
    serverId: string
    workspacePath?: string | null
    timeoutMs?: number
  }): Promise<McpServerLifecycleResult> =>
    (ipcRenderer.invoke('mcp:health-check-server', params) as Promise<McpServerLifecycleResult>).then((result) => {
      clearCachedInvokes('mcp:list-server-runtimes')
      return result
    }),
    getMcpServerRuntime: (params: {
    serverId: string
  }): Promise<McpServerRuntimeSnapshot> =>
    ipcRenderer.invoke('mcp:get-server-runtime', params),
    listMcpServerRuntimes: (): Promise<McpServerRuntimeSnapshot[]> =>
    cachedInvoke('mcp:list-server-runtimes', IPC_CACHE_TTL_MS.mcpRuntimeList),
    readConnectedMcpServerCount: (scope: { sessionId: string; workspacePath?: string | null }): Promise<number> =>
      ipcRenderer.invoke('mcp:connected-count', scope),
    onConnectedMcpServersChanged: (listener: (sessionId?: string) => void) => {
      const handle = (_event: Electron.IpcRendererEvent, sessionId?: string) => listener(sessionId)
      ipcRenderer.on('mcp:connected-changed', handle)
      return () => { ipcRenderer.removeListener('mcp:connected-changed', handle) }
    },
    listMcpTrustedRuntimes: (): Promise<McpTrustedRuntimeProjection[]> =>
    cachedInvoke('mcp:list-trusted-runtimes', IPC_CACHE_TTL_MS.mcpRuntimeList),
    onMcpRuntimeUpdate: (callback: (snapshot: McpServerRuntimeUpdate) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: McpServerRuntimeUpdate) => {
      clearCachedInvokes('mcp:list-server-runtimes')
      callback(snapshot)
    }
    ipcRenderer.on('mcp:runtime-updated', handler)
    return () => {
      ipcRenderer.removeListener('mcp:runtime-updated', handler)
    }
  },
  }
}
