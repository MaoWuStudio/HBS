// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { STORAGE_MANAGEMENT_CHANNELS } from '@shared/contracts/storageManagement'
import {
  getDefaultStorageManagementService,
  type StorageManagementService,
} from '../../services/persistence/storage-management-service'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'

export function registerStorageHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
  service: StorageManagementService = getDefaultStorageManagementService(),
): void {
  const handle = <Args extends unknown[], Result>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => Result,
  ) => {
    ipcMain.handle(channel, (event, ...args: Args) => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      return listener(event, ...args)
    })
  }

  handle(STORAGE_MANAGEMENT_CHANNELS.inspect, () => service.inspect())

  handle(STORAGE_MANAGEMENT_CHANNELS.clearCache, (_event, payload: unknown) =>
    service.clearCache(payload),
  )

  handle(STORAGE_MANAGEMENT_CHANNELS.openDirectory, (_event, payload: unknown) =>
    service.openDirectory(payload),
  )
}
