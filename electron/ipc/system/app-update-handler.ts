// SPDX-License-Identifier: MPL-2.0

import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { APP_UPDATE_CHANNELS, type AppUpdateSnapshotDto } from '@shared/app/appUpdates'
import { APP_SHUTDOWN_CHANNELS } from '@shared/app/appShutdown'
import type { AppShutdownCoordinator } from '../../services/config/app-shutdown-coordinator'
import type { AppUpdateService } from '../../services/config/app-update-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'

export function registerAppShutdownHandlers(
  windowGetter: () => BrowserWindow | null,
  location: HostPinnedAppLocation,
  shutdown: AppShutdownCoordinator,
  rendererReady: () => void,
): () => void {
  ipcMain.handle(APP_SHUTDOWN_CHANNELS.getState, event => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    rendererReady()
    return shutdown.getState()
  })
  ipcMain.handle(APP_SHUTDOWN_CHANNELS.action, (event, action: unknown, revision: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    if ((action !== 'cancel' && action !== 'after-tasks' && action !== 'now' && action !== 'change' &&
        action !== 'retry' && action !== 'discard') ||
        typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
      throw new TypeError('invalid_shutdown_action')
    }
    return shutdown.action(action, revision)
  })
  return () => {
    ipcMain.removeHandler(APP_SHUTDOWN_CHANNELS.getState)
    ipcMain.removeHandler(APP_SHUTDOWN_CHANNELS.action)
  }
}

export function registerAppUpdateHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
  service: AppUpdateService,
  requestUpdate: () => void,
): () => void {
  const handle = <Result>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => Result,
  ) => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      return listener(event, ...args)
    })
  }

  handle(APP_UPDATE_CHANNELS.getState, () => service.getState())
  handle(APP_UPDATE_CHANNELS.check, () => service.checkForUpdates())
  handle(APP_UPDATE_CHANNELS.download, () => service.downloadUpdate())
  handle(APP_UPDATE_CHANNELS.restartAndInstall, () => {
    if (service.getState().status === 'downloaded') requestUpdate()
    return service.getState()
  })
  handle(APP_UPDATE_CHANNELS.notifyOnline, () => {
    service.notifyTrigger('network_online')
    return service.getState()
  })
  handle(APP_UPDATE_CHANNELS.setAllowPrerelease, (_event, rawAllowPrerelease: unknown) => {
    if (typeof rawAllowPrerelease !== 'boolean') {
      throw new TypeError('allowPrerelease must be a boolean')
    }
    return service.setAllowPrerelease(rawAllowPrerelease)
  })

  const unsubscribe = service.subscribe((snapshot: AppUpdateSnapshotDto) => {
    const win = windowGetter()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    try {
      win.webContents.send(APP_UPDATE_CHANNELS.stateChanged, snapshot)
    } catch {
      // Latest state remains queryable via getState when a window reopens.
    }
  })

  return () => {
    unsubscribe()
    ipcMain.removeHandler(APP_UPDATE_CHANNELS.getState)
    ipcMain.removeHandler(APP_UPDATE_CHANNELS.check)
    ipcMain.removeHandler(APP_UPDATE_CHANNELS.download)
    ipcMain.removeHandler(APP_UPDATE_CHANNELS.restartAndInstall)
    ipcMain.removeHandler(APP_UPDATE_CHANNELS.notifyOnline)
    ipcMain.removeHandler(APP_UPDATE_CHANNELS.setAllowPrerelease)
  }
}
