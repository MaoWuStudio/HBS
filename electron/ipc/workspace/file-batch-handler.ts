// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { FILE_BATCH_READ_CHANNEL, FILE_BATCH_UNDO_CHANNEL, FILE_BATCH_CHANGED_CHANNEL } from '@shared/workspace/fileBatchOperations'
import { assertHostPinnedMainFrame, isHostPinnedAppUrl, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { installHostFileBatchService } from '../../services/host/file-batch'

export function registerFileBatchHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation): void {
  const service = installHostFileBatchService()
  const identity = (raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('file_batch_input_invalid')
    const value = raw as Record<string, unknown>
    if (typeof value.changeId !== 'string' || typeof value.sessionId !== 'string' || Object.keys(value).some((key) => key !== 'changeId' && key !== 'sessionId')) throw new Error('file_batch_input_invalid')
    return { changeId: value.changeId, sessionId: value.sessionId }
  }
  ipcMain.handle(FILE_BATCH_READ_CHANNEL, (event, raw: unknown) => { assertHostPinnedMainFrame(event, getWindow, location); const value = identity(raw); return service.read(value.changeId, value.sessionId) })
  ipcMain.handle(FILE_BATCH_UNDO_CHANNEL, async (event, raw: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    const value = identity(raw), result = await service.undo(value.changeId, value.sessionId)
    const window = getWindow()
    try { if (window && !window.isDestroyed() && isHostPinnedAppUrl(window.webContents.getURL(), location)) window.webContents.send(FILE_BATCH_CHANGED_CHANNEL, { ...value, result }) } catch { /* The durable receipt can be read again. */ }
    return result
  })
}
