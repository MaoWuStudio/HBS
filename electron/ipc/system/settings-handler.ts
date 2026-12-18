// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { SETTINGS_UNDO_CHANNEL, SETTINGS_CHANGE_GET_CHANNEL, SETTINGS_CHANGE_UPDATED_CHANNEL, SETTINGS_RENDERER_READY_CHANNEL, SETTINGS_RENDERER_RESPONSE_CHANNEL } from '@shared/settings/settingsOperations'
import type { ProductBootstrapState } from '@shared/app/productBootstrap'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { installHostSettings } from '../../services/host/settings'

export function registerSettingsHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation, applyProductBootstrap: (snapshot: ProductBootstrapState) => void): void {
  const { service, renderer, trusted } = installHostSettings(getWindow, location, applyProductBootstrap)
  ipcMain.on(SETTINGS_RENDERER_READY_CHANNEL, (event, ready: unknown) => {
    try {
      assertHostPinnedMainFrame(event as IpcMainInvokeEvent, getWindow, location)
      if (typeof ready === 'boolean' && getWindow()) renderer.setReady(getWindow()!, ready)
    } catch { /* Untrusted frames cannot offer a preferences execution port. */ }
  })
  ipcMain.handle(SETTINGS_RENDERER_RESPONSE_CHANNEL, (event, response: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    return getWindow() ? renderer.respond(getWindow()!, response) : false
  })
  const readChangeIdentity = (input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('settings_undo_input_invalid')
    const row = input as Record<string, unknown>
    if (Object.keys(row).some((key) => key !== 'changeId' && key !== 'sessionId') || typeof row.changeId !== 'string' || !row.changeId || typeof row.sessionId !== 'string' || !row.sessionId) throw new TypeError('settings_undo_input_invalid')
    return { changeId: row.changeId, sessionId: row.sessionId }
  }
  ipcMain.handle(SETTINGS_CHANGE_GET_CHANNEL, (event, input: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const identity = readChangeIdentity(input)
    return service.readChange(identity.changeId, identity.sessionId)
  })
  ipcMain.handle(SETTINGS_UNDO_CHANNEL, async (event, input: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const identity = readChangeIdentity(input), result = await service.undo(identity.changeId, identity.sessionId)
    const window = getWindow()
    try { if (window && trusted(window)) window.webContents.send(SETTINGS_CHANGE_UPDATED_CHANNEL, { ...identity, result }) } catch { /* The committed receipt is available on the next read. */ }
    return result
  })
}
