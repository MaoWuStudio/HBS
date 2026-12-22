// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { SERVICE_CONNECTION_CHANNELS } from '@shared/contracts/serviceConnections'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { installHostServiceConfiguration } from '../../services/host/service-configuration'

export function registerServiceConfigurationHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  const { service, trustedWindow, reply, setReady } = installHostServiceConfiguration(getWindow, location)
  ipcMain.on(SERVICE_CONNECTION_CHANNELS.credentialReady, (event, ready: unknown) => {
    try {
      assertHostPinnedMainFrame(event, getWindow, location)
      setReady(ready)
    } catch { /* Untrusted frames cannot offer a credential input surface. */ }
  })
  ipcMain.handle(SERVICE_CONNECTION_CHANNELS.execute, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('service_request_invalid')
    const input = payload as { request?: unknown; sessionId?: unknown; workspacePath?: unknown }
    if (input.sessionId !== undefined && typeof input.sessionId !== 'string' || input.workspacePath !== undefined && input.workspacePath !== null && typeof input.workspacePath !== 'string') throw new Error('service_context_invalid')
    return service.execute(input.request, { sessionId: typeof input.sessionId === 'string' ? input.sessionId : '', invocationId: randomUUID(),
      workspacePath: typeof input.workspacePath === 'string' ? input.workspacePath : null,
      assertCurrent: () => { trustedWindow() }, approve: async () => ({ approved: true }),
    })
  })
  ipcMain.handle(SERVICE_CONNECTION_CHANNELS.credentialReply, (event, payload: unknown) => {
    assertHostPinnedMainFrame(event, getWindow, location)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
    const input = payload as { requestId?: unknown; value?: unknown; cancelled?: unknown; confirmed?: unknown; openGuide?: unknown }
    return reply(input)
  })
}
