// SPDX-License-Identifier: MPL-2.0
import {
  ipcMain,
  type BrowserWindow,
} from 'electron'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../../runtime/host-pinned-app-trust'
import { resolvePendingClarificationRequest } from '../../../services/chat/permissions/clarification'

export function registerClarificationRequestHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  ipcMain.handle('clarification:respond', (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return resolvePendingClarificationRequest(payload)
  })
}
