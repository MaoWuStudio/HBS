// SPDX-License-Identifier: MPL-2.0
/**
 * Electron Preload — IPC 桥接聚合入口
 *
 * 渲染进程通过 window.workbench 调用主进程功能；具体领域桥实现位于 ./preload/api-*.ts。
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { SKILL_PRESENTATION_CHANNELS } from '@shared/assets/skillCatalog'
import { EXTENSION_CHANNELS } from '@shared/extensions/extensionContracts'
import { createAgentsPreloadApi } from './preload/api-agents'
import { createBrowserTerminalPreloadApi } from './preload/api-browser-terminal'
import { createChatPreloadApi } from './preload/api-chat'
import { createExtensionsPreloadApi } from './preload/api-extensions'
import { createProvidersPreloadApi } from './preload/api-providers'
import { createRuntimePreloadApi } from './preload/api-runtime'
import { createSystemPreloadApi } from './preload/api-system'
import { createWorkspacePreloadApi } from './preload/api-workspace'
import { createPreloadIpcCache, type PreloadBridgeContext } from './preload/preload-ipc-cache'
import { createPreloadProtocolEventApi } from './preload/preload-protocol-event-api'

const { cachedInvoke, clearCachedInvokes } = createPreloadIpcCache(ipcRenderer)

// Invalidate even when no skill menu is mounted; listeners must never reload stale slots.
ipcRenderer.on(SKILL_PRESENTATION_CHANNELS.changed, () => clearCachedInvokes('assets:list-manifests'))
ipcRenderer.on(EXTENSION_CHANNELS.changed, () => clearCachedInvokes('assets:list-manifests'))

const bridgeContext: PreloadBridgeContext = {
  ipcRenderer,
  webUtils,
  cachedInvoke,
  clearCachedInvokes,
}

const workbenchApi = {
  ...createSystemPreloadApi(bridgeContext),
  ...createExtensionsPreloadApi(bridgeContext),
  ...createBrowserTerminalPreloadApi(bridgeContext),
  ...createAgentsPreloadApi(bridgeContext),
  ...createProvidersPreloadApi(bridgeContext),
  ...createRuntimePreloadApi(bridgeContext),
  ...createChatPreloadApi(bridgeContext),
  ...createWorkspacePreloadApi(bridgeContext),
  ...createPreloadProtocolEventApi({
    ipcRenderer,
    clearCachedInvokes,
    protocolMessageChannel: 'bridge:message',
  }),
}

contextBridge.exposeInMainWorld('workbench', workbenchApi)

export type WorkbenchApi = typeof workbenchApi
