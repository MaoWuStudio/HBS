// SPDX-License-Identifier: MPL-2.0
import {
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'
import type {
  SessionTrashPayload,
  TrashListPayload,
  TrashPermanentDeletePayload,
  TrashRestorePayload,
  TrashSettingsUpdatePayload,
  TrashTemporarySessionsDeletePayload,
} from '@shared/chat/workbenchProtocol'
import type { DbSessionHistoryMutationWithSessionResult } from '../../services/persistence/database/app-database'
import { changeSessionArchives } from '../../services/trash/session-archive-batch'
import { loadTrashSettings, saveTrashSettings } from '../../services/config/config-store'
import {
  deleteTrashPermanentTool,
  deleteTemporarySessionsPermanentTool,
  listTrashTool,
  restoreTrashToolWithCoreRecovery,
  trashSessionTool,
} from '../../services/trash/trash-tool-handler'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'
import { projectRendererSessionHistoryCommit } from '../../services/persistence/session-history-commit-read-model'
import { emitProtocolMessage } from '../../main/protocol-message-emitter'

export function registerTrashHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  const assertTrustedSender = (event: IpcMainInvokeEvent) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
  }

  ipcMain.handle('trash:settings:get', (event) => {
    assertTrustedSender(event)
    return loadTrashSettings()
  })

  ipcMain.handle('trash:settings:set', (event, payload: TrashSettingsUpdatePayload) => {
    assertTrustedSender(event)
    return saveTrashSettings(payload)
  })

  ipcMain.handle('trash:list', (event, payload?: TrashListPayload) => {
    assertTrustedSender(event)
    return listTrashTool(payload)
  })

  ipcMain.handle('trash:session', (event, payload: SessionTrashPayload) => {
    assertTrustedSender(event)
    return trashSessionTool(payload)
  })

  const publishRecovery = (history: DbSessionHistoryMutationWithSessionResult) => {
    const win = windowGetter()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    try {
      emitProtocolMessage(win, projectRendererSessionHistoryCommit('trash_restore_recovery', history))
    } catch (error) {
      console.warn('[Trash] Failed to publish Core restore recovery:', error)
    }
  }

  ipcMain.handle('trash:restore', async (event, payload: TrashRestorePayload) => {
    assertTrustedSender(event)
    const restored = await restoreTrashToolWithCoreRecovery(payload)
    if (restored.coreHistory) publishRecovery(restored.coreHistory)
    return restored.result
  })

  ipcMain.handle('session:change-archives', (event, payload: unknown) => {
    assertTrustedSender(event)
    return changeSessionArchives(payload)
  })

  ipcMain.handle('trash:delete-permanent', (event, payload: TrashPermanentDeletePayload) => {
    assertTrustedSender(event)
    return deleteTrashPermanentTool(payload)
  })

  ipcMain.handle('trash:sessions:delete-temporary', (event, payload?: TrashTemporarySessionsDeletePayload) => {
    assertTrustedSender(event)
    return deleteTemporarySessionsPermanentTool(payload)
  })
}
