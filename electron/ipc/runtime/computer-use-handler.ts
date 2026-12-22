// SPDX-License-Identifier: MPL-2.0
import {
  COMPUTER_USE_PREVIEW_CHANNEL,
  COMPUTER_USE_CONTROL_CHANNEL,
  COMPUTER_USE_GET_STATE_CHANNEL,
  COMPUTER_USE_STATE_CHANGED_CHANNEL,
  type ComputerUseControlAction,
  type ComputerUseControlResult,
  type ComputerUseStatusSnapshot,
} from '@shared/computer-use/computerUseState'
import { type BrowserWindow, ipcMain } from 'electron'
import { ensureComputerUsePlugin } from '../../services/computer-use/computer-use-plugin'
import { getComputerUseService } from '../../services/computer-use/computer-use-service'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from './host-pinned-app-trust'

function parseRecord(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('computer_use_request_invalid')
  }
  return value as Record<string, unknown>
}

function parseControlAction(value: unknown): ComputerUseControlAction {
  if (
    value === 'pause'
    || value === 'resume'
    || value === 'stop'
    || value === 'revoke-camera'
    || value === 'request-elevation'
    || value === 'revoke-elevation'
  ) {
    return value
  }
  throw new Error('computer_use_control_action_invalid')
}

function parseOptionalSessionId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string') throw new Error('computer_use_request_invalid')
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

let activeCleanup: (() => Promise<void>) | null = null

export function registerComputerUseHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
): void {
  const service = getComputerUseService()
  void ensureComputerUsePlugin()
    .then(() => service.ensurePersistentElevationSynced(true))
    .catch(() => {})

  const unsubscribe = service.subscribeState((snapshot: ComputerUseStatusSnapshot) => {
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(COMPUTER_USE_STATE_CHANGED_CHANNEL, snapshot)
    }
  })

  ipcMain.removeHandler(COMPUTER_USE_PREVIEW_CHANNEL)
  ipcMain.handle(COMPUTER_USE_PREVIEW_CHANNEL, async (event, id: unknown) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    return service.readPreview(id)
  })

  ipcMain.removeHandler(COMPUTER_USE_GET_STATE_CHANNEL)
  ipcMain.handle(COMPUTER_USE_GET_STATE_CHANNEL, async (event): Promise<ComputerUseStatusSnapshot> => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
    await ensureComputerUsePlugin().catch(() => false)
    await service.ensurePersistentElevationSynced(true).catch(() => {})
    return service.getState()
  })

  ipcMain.removeHandler(COMPUTER_USE_CONTROL_CHANNEL)
  ipcMain.handle(
    COMPUTER_USE_CONTROL_CHANNEL,
    async (event, payload: unknown): Promise<ComputerUseControlResult> => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      const record = parseRecord(payload)
      const action = parseControlAction(record.action)
      const sessionId = parseOptionalSessionId(record.sessionId)
      if (action === 'revoke-camera' && sessionId) return service.revokeCamera(sessionId)
      if (action === 'revoke-camera') throw new Error('camera_session_required')
      if (action === 'request-elevation') {
        await ensureComputerUsePlugin().catch(() => false)
        return await service.requestElevation({
          rootSessionId: sessionId,
          scope: sessionId ? 'session' : 'persistent',
        })
      }
      if (action === 'revoke-elevation') return await service.revokeElevation(sessionId)
      if (action === 'pause') return await service.pause(sessionId)
      if (action === 'resume') return await service.resume(sessionId)
      return await service.stop(sessionId)
    },
  )

  activeCleanup = async () => {
    unsubscribe()
    ipcMain.removeHandler(COMPUTER_USE_PREVIEW_CHANNEL)
    ipcMain.removeHandler(COMPUTER_USE_GET_STATE_CHANNEL)
    ipcMain.removeHandler(COMPUTER_USE_CONTROL_CHANNEL)
    await service.shutdown()
  }
}

export async function shutdownComputerUseHandlers(): Promise<void> {
  const cleanup = activeCleanup
  activeCleanup = null
  if (cleanup) {
    await cleanup()
  } else {
    await getComputerUseService().shutdown()
  }
}
