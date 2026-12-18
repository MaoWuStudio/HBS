// SPDX-License-Identifier: MPL-2.0
import {
  currentExtensionRemoteUpdateScheduler,
} from './extension-remote-update-scheduler'
import type { BrowserWindow } from 'electron'
import {
  EXTENSION_CHANNELS,
} from '@shared/extensions/extensionContracts'
import { ensureBrowserControlPlugin } from '../browser/browser-control-plugin'
import { ensureComputerUsePlugin } from '../computer-use/computer-use-plugin'
import { getExtensionManager } from './extension-manager-instance'
import { invalidateAllSessionRuntimeAssetInventories } from '../harness/agents/agent-runtime-assembly'
import { SKILL_PRESENTATION_CHANNELS } from '@shared/assets/skillCatalog'
import { isHostPinnedAppUrl, type HostPinnedAppLocation } from '../host/host-pinned-app-location'
import { BUILTIN_MODULE_CHANNELS } from '@shared/extensions/builtinModules'
import { getBuiltinModuleManager } from './builtin-module-manager'

export async function notifyExtensionInventoryChanged(windowGetter: () => BrowserWindow | null, location: HostPinnedAppLocation | null): Promise<void> {
  await ensureBrowserControlPlugin()
  await ensureComputerUsePlugin()
  invalidateAllSessionRuntimeAssetInventories()
  const snapshot = await getExtensionManager().list(), win = windowGetter()
  currentExtensionRemoteUpdateScheduler()?.reconcileInstalled(snapshot.extensions)
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed() && isHostPinnedAppUrl(win.webContents.getURL(), location)) {
    win.webContents.send(EXTENSION_CHANNELS.changed, snapshot)
    win.webContents.send(BUILTIN_MODULE_CHANNELS.changed, getBuiltinModuleManager().read())
    win.webContents.send(SKILL_PRESENTATION_CHANNELS.changed)
  }
}
